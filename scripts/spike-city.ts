/**
 * spike-city: the desk's city memory (Pinecone + Apify), measured from inside the Sprite. No keys on the box.
 *
 *   AGENT_HOME=~/dev-city/.agent bun run scripts/spike-city.ts <selftest|store|pinecone|stress|apify|hours|memory|all>
 *
 * Phases. Each one writes JSON to $AGENT_HOME/spike-city/ and prints a summary.
 *   store     Apify sommelier. Free.
 *             - Keyless public Store search (includeInputSchema) for 5 needs: the raw need phrase plus a tool query.
 *             - Adds the same developers' other Store Actors, and keyless Actor details (minimum cap, default memory).
 *             - Scores verification, 30-day users, rating, price and schema fit.
 *   pinecone  create-for-model of bg-city-sparse (pinecone-sparse-english-v0) and bg-city-dense (llama-text-embed-v2).
 *             - Upserts 40 synthetic records into namespace spike-eval.
 *             - Compares dense-only with dense+sparse reciprocal rank fusion on 20 queries (half exact names), plus
 *               integrated rerank when the dense and sparse top hits disagree.
 *             - Each run spends 26 of Pinecone Starter's 500 monthly rerank requests (measured; capped by SPIKE_RERANK_BUDGET).
 *   stress    The same comparison on 36 same-brand chain stores told apart only by store number or street
 *             address (namespace spike-stress). It reranks only on disagreement.
 *   apify     ONE capped run of the store phase's best feasible Maps Actor for LIVE_QUERY.
 *             - Caps: ≤ $0.10, 10 results, reviews and contacts off.
 *             - Refuses a second paid run while $AGENT_HOME/spike-city/apify-run.json exists.
 *             - Maps the places to city records, upserts them into both indexes (namespace spike-live), reports
 *               open-now computed in code, then times a lookup from memory.
 *             - `apify --geo` (not run; needs approval for a second paid run, about $0.01): query "24 hour pharmacy"
 *               with the hospital's coordinates and a 1.5 km radius. It has its own guard and *-geo.json outputs.
 *   hours     Re-run the hours parsing and open-now report on the saved dataset items. Free.
 *   memory    Time the "24-hour pharmacy" lookup from Pinecone again (no rerank).
 *   selftest  Offline checks of the hours parser, open-now, geohash and RRF. No network.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { call, callUrl, sleep } from "../src/core/gateway.ts";
import { ledger } from "../src/core/ledger.ts";
import { mapLimit } from "../src/core/util.ts";
import * as apify from "../src/partners/apify.ts";
import * as pine from "../src/partners/pinecone.ts";

// =============================================================================================
// Config
// =============================================================================================
const ACTOR = "spike-city";
const HOME = process.env.AGENT_HOME ?? `${process.env.HOME ?? "/home/sprite"}/.agent`;
const OUT = join(HOME, "spike-city");

const DENSE = "bg-city-dense";
const SPARSE = "bg-city-sparse";
const DENSE_MODEL = "llama-text-embed-v2";
const SPARSE_MODEL = "pinecone-sparse-english-v0";
const NS_EVAL = "spike-eval"; // synthetic records only
const NS_LIVE = "spike-live"; // real public business data from the one Apify run
const INDEX_TAGS = { owner: "hacksgiving", app: "break-glass", purpose: "city-memory" };
const RERANK_MODEL = "bge-reranker-v2-m3";
const RRF_K = 60;
const TOP_K = 10;
const PASSES = Number(process.env.SPIKE_PASSES ?? 2);
const RERANK_BUDGET = Number(process.env.SPIKE_RERANK_BUDGET ?? 60);
const FIELDS = ["name", "kind", "text"] as const;

const HOSPITAL = { name: "Northwestern Memorial Hospital", lat: 41.8956, lng: -87.6214, tz: "America/Chicago" } as const;
/**
 * `apify --geo` is the corrected input, not run yet: the place type goes in `query` and the hospital's coordinates
 * in the Actor's geometry fields. Measured on the plain run: "… near Northwestern Memorial Hospital Chicago" in the
 * query string returned the hospital's own pavilions first and only 4 places. It has its own run guard and output files.
 */
const GEO = process.argv.includes("--geo");
const GEO_RADIUS_KM = 1.5;
const LIVE_QUERY = GEO ? "24 hour pharmacy" : "24 hour pharmacy near Northwestern Memorial Hospital Chicago";
const SUFFIX = GEO ? "-geo" : "";
const RUN_CAP_USD = 0.1;
const RESULT_LIMIT = 10;
const MEMORY_SAMPLES = 20;
const RUN_TIMEOUT_SECS = Number(process.env.SPIKE_APIFY_TIMEOUT_SECS ?? 180);
/** Which column of Apify's tiered event prices applies to our account (the connector's account is on the free plan). */
const APIFY_TIER = process.env.APIFY_TIER ?? "FREE";
/** Platform price per compute unit, from our own runs (docs/facts/world.md: 0.0014 CU → $0.000451, 0.0017 CU → $0.000513). */
const CU_USD = 0.32;
const VALID_DAYS = 30;

const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

// =============================================================================================
// Small helpers
// =============================================================================================
type Item = Record<string, unknown>;

const save = (name: string, v: unknown) => writeFileSync(join(OUT, name), `${JSON.stringify(v, null, 2)}\n`);
const load = <T>(name: string): T | null => (existsSync(join(OUT, name)) ? (JSON.parse(readFileSync(join(OUT, name), "utf8")) as T) : null);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const usd = (x: number | null) => (x === null ? "?" : `$${x.toFixed(x !== 0 && Math.abs(x) < 0.01 ? 5 : 3)}`);
const uniq = <T>(xs: readonly T[]): T[] => [...new Set(xs)];

/** Nearest-rank percentile (with n = 20, p95 is the 19th value). */
function pct(xs: readonly number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.max(0, Math.ceil(q * s.length) - 1)] ?? Number.NaN);
}
const stats = (xs: readonly number[]) =>
  xs.length === 0 ? { n: 0 } : { n: xs.length, p50: pct(xs, 0.5), p95: pct(xs, 0.95), min: Math.round(Math.min(...xs)), max: Math.round(Math.max(...xs)) };

async function timed<T>(f: () => Promise<T>): Promise<[T, number]> {
  const t0 = performance.now();
  const v = await f();
  return [v, performance.now() - t0];
}

// =============================================================================================
// Geography
// =============================================================================================
const GH32 = "0123456789bcdefghjkmnpqrstuvwxyz";

/** Standard geohash. Precision 6 is a cell of about 1.2 km × 0.6 km. */
function geohash(lat: number, lng: number, precision = 6): string {
  let latLo = -90;
  let latHi = 90;
  let lngLo = -180;
  let lngHi = 180;
  let hash = "";
  let bits = 0;
  let ch = 0;
  let even = true;
  while (hash.length < precision) {
    if (even) {
      const mid = (lngLo + lngHi) / 2;
      if (lng >= mid) {
        ch = (ch << 1) | 1;
        lngLo = mid;
      } else {
        ch <<= 1;
        lngHi = mid;
      }
    } else {
      const mid = (latLo + latHi) / 2;
      if (lat >= mid) {
        ch = (ch << 1) | 1;
        latLo = mid;
      } else {
        ch <<= 1;
        latHi = mid;
      }
    }
    even = !even;
    if (++bits === 5) {
      hash += GH32.charAt(ch);
      bits = 0;
      ch = 0;
    }
  }
  return hash;
}

function distanceM(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const s = Math.sin(rad(bLat - aLat) / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(rad(bLng - aLng) / 2) ** 2;
  return Math.round(2 * 6_371_000 * Math.asin(Math.sqrt(s)));
}

// =============================================================================================
// Opening hours: parse the Actor's strings, store them as hours_struct, compute "open now" in code
// =============================================================================================
/** One opening span in the place's local time: day 0 = Sunday, minutes from local midnight; close > 1440 runs past midnight. */
interface Period {
  d: number;
  open: number;
  close: number;
}
interface Hours {
  tz: string;
  tzSource: "actor" | "city-default" | "synthetic";
  /** Days whose hours were parsed completely (a "Closed" day counts as known). */
  daysKnown: number[];
  periods: Period[];
  alwaysOpen: boolean;
  unparsed: string[];
}

function normalizeHoursText(raw: string): string {
  return raw
    .replace(/[    ‎‏]/g, " ")
    .replace(/[‒–—―]/g, "–")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function toMinutes(h: number, m: number, mer: "am" | "pm" | null): number {
  return mer === null ? h * 60 + m : ((h % 12) + (mer === "pm" ? 12 : 0)) * 60 + m;
}

/**
 * One day's hours text → spans in minutes. Handles "Open 24 hours", "Closed", "7 AM–10 PM", "7:30 AM to 9 PM",
 * "11 AM–2 PM, 5–10 PM" (a missing first meridiem takes the second's), closes at "12 AM" (midnight) and past midnight.
 * Returns null for anything else, so the caller can say "unknown" instead of guessing.
 */
function parseDayHours(raw: string): Array<[number, number]> | null {
  const s = normalizeHoursText(raw).replace(/\(.*?\)/g, "").trim();
  if (!s) return null;
  if (/^(open )?24 hours$|^open 24\/7$|^24\/7$/.test(s)) return [[0, 1440]];
  if (s === "closed") return [];
  const out: Array<[number, number]> = [];
  for (const part of s.split(/\s*[,;]\s*/)) {
    const m = /^(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?\s*(?:–|-|to)\s*(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?$/.exec(part);
    if (!m) return null;
    const mer = (x: string | undefined): "am" | "pm" | null => (x ? (x.startsWith("p") ? "pm" : "am") : null);
    const endMer = mer(m[6]);
    const open = toMinutes(Number(m[1]), Number(m[2] ?? 0), mer(m[3]) ?? endMer);
    let close = toMinutes(Number(m[4]), Number(m[5] ?? 0), endMer);
    if (open >= 1440 || close > 1440) return null;
    if (close <= open) close += 1440;
    out.push([open, close]);
  }
  return out;
}

function dayIndex(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  const i = DAY_NAMES.findIndex((d) => s.startsWith(d) || s.startsWith(d.slice(0, 3)));
  return i < 0 ? null : i;
}

/**
 * The Actor's hours → Hours. It accepts three shapes:
 * - scraperlink: `openingHoursDetailed: [{day, hours: string[]}]` or `openingHours: {Day: string}`.
 * - compass: `openingHours: [{day, hours}]`.
 */
/** `[{day, hours}]` (hours a string or string[]) or `{Day: string | string[]}` → day index → hour strings. */
function collectDays(src: unknown): Map<number, string[]> {
  const days = new Map<number, string[]>();
  const put = (day: unknown, hours: unknown) => {
    const d = dayIndex(day);
    if (d !== null) days.set(d, [...(days.get(d) ?? []), ...strings(hours)]);
  };
  if (Array.isArray(src)) for (const e of src) put((e as Item)?.day, (e as Item)?.hours);
  else if (src && typeof src === "object") for (const [k, v] of Object.entries(src as Item)) put(k, v);
  return days;
}

function hoursFromItem(it: Item, fallbackTz: string): Hours & { shape: string; raw: string[] } {
  let shape = "none";
  let days = new Map<number, string[]>();
  const detailed = it.openingHoursDetailed;
  const oh = it.openingHours;
  if (Array.isArray(detailed) && detailed.length > 0) {
    shape = "openingHoursDetailed: [{day, hours: string[]}]";
    days = collectDays(detailed);
  } else if (Array.isArray(oh) && oh.length > 0) {
    shape = "openingHours: [{day, hours}]";
    days = collectDays(oh);
  } else if (oh && typeof oh === "object") {
    shape = "openingHours: {Day: string}";
    days = collectDays(oh);
  }
  const actorTz = str(it.timezone) ?? str(it.timeZone);
  return { ...weekFromDays(days, actorTz ?? fallbackTz, actorTz ? "actor" : "city-default"), shape };
}

/** scraperlink `serviceHours: {"<service>": {Day: hours}}`, e.g. a pharmacy counter inside a 24-hour store. */
function serviceHoursFromItem(it: Item, fallbackTz: string): Record<string, Hours & { raw: string[] }> {
  const sh = it.serviceHours;
  if (!sh || typeof sh !== "object" || Array.isArray(sh)) return {};
  const actorTz = str(it.timezone) ?? str(it.timeZone);
  return Object.fromEntries(Object.entries(sh as Item).map(([name, v]) => [name, weekFromDays(collectDays(v), actorTz ?? fallbackTz, actorTz ? "actor" : "city-default")]));
}
const pharmacyService = (svc: Record<string, Hours>): [string, Hours] | null => Object.entries(svc).find(([name]) => /pharmac/i.test(name)) ?? null;

function weekFromDays(days: Map<number, string[]>, tz: string, tzSource: Hours["tzSource"]): Hours & { raw: string[] } {
  const periods: Period[] = [];
  const daysKnown: number[] = [];
  const unparsed: string[] = [];
  const raw: string[] = [];
  for (const [d, list] of [...days].sort((a, b) => a[0] - b[0])) {
    let ok = list.length > 0;
    for (const s of list) {
      raw.push(s);
      const spans = parseDayHours(s);
      if (!spans) {
        ok = false;
        unparsed.push(`${DAY_SHORT[d]}: ${s}`);
        continue;
      }
      for (const [open, close] of spans) periods.push({ d, open, close });
    }
    if (ok) daysKnown.push(d);
  }
  return {
    tz,
    tzSource,
    daysKnown,
    periods,
    alwaysOpen: daysKnown.length === 7 && [0, 1, 2, 3, 4, 5, 6].every((d) => periods.some((p) => p.d === d && p.open === 0 && p.close >= 1440)),
    unparsed,
    raw,
  };
}

/** Synthetic records: hours given as [open, close] in hours since local midnight; [0, 24] = all day; null = closed. */
type Span = readonly [number, number];
type WeekSpec = Partial<Record<"all" | "wk" | "we" | "sat" | "sun", Span | null>>;
function weekHours(spec: WeekSpec): Hours {
  const periods: Period[] = [];
  for (let d = 0; d < 7; d++) {
    const own = d === 0 ? spec.sun : d === 6 ? spec.sat : spec.wk;
    const weekend = d === 0 || d === 6;
    const span = own !== undefined ? own : weekend && spec.we !== undefined ? spec.we : spec.all;
    if (!span) continue;
    const open = Math.round(span[0] * 60);
    let close = Math.round(span[1] * 60);
    if (close <= open) close += 1440;
    periods.push({ d, open, close });
  }
  const alwaysOpen = periods.length === 7 && periods.every((p) => p.open === 0 && p.close >= 1440);
  return { tz: HOSPITAL.tz, tzSource: "synthetic", daysKnown: [0, 1, 2, 3, 4, 5, 6], periods, alwaysOpen, unparsed: [] };
}

/** hours_struct as stored in Pinecone. Metadata must be flat, so it is a JSON string; periods are [day, open, close]. */
function hoursJson(h: Hours): string {
  return JSON.stringify({
    v: 1,
    tz: h.tz,
    tz_source: h.tzSource,
    days_known: h.daysKnown,
    periods: h.periods.map((p) => [p.d, p.open, p.close]),
    always_open: h.alwaysOpen,
    ...(h.unparsed.length > 0 ? { unparsed: h.unparsed } : {}),
  });
}

function hoursFromJson(s: string): Hours {
  const o = JSON.parse(s) as { tz: string; tz_source: Hours["tzSource"]; days_known: number[]; periods: Array<[number, number, number]>; always_open: boolean; unparsed?: string[] };
  return { tz: o.tz, tzSource: o.tz_source, daysKnown: o.days_known, periods: o.periods.map(([d, open, close]) => ({ d, open, close })), alwaysOpen: o.always_open, unparsed: o.unparsed ?? [] };
}

function localClock(at: Date, tz: string): { d: number; m: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { d: (DAY_SHORT as readonly string[]).indexOf(get("weekday")), m: Number(get("hour")) * 60 + Number(get("minute")) };
}

/** Open at local (day, minute)? null = we don't know (that day's hours are missing or unparsed). */
function openAtLocal(h: Pick<Hours, "periods" | "daysKnown">, d: number, m: number): boolean | null {
  const prev = (d + 6) % 7;
  if (h.periods.some((p) => p.d === prev && p.close > 1440 && m < p.close - 1440)) return true;
  if (h.periods.some((p) => p.d === d && m >= p.open && m < p.close)) return true;
  return h.daysKnown.includes(d) ? false : null;
}
const openAt = (h: Hours, at: Date) => {
  const { d, m } = localClock(at, h.tz);
  return openAtLocal(h, d, m);
};

/** Google's own state string at scrape time, e.g. "Open · Closes 10 PM", "Closed · Opens 9 AM", "Open 24 hours". */
function googleOpen(state: string | undefined): boolean | null {
  if (!state) return null;
  const s = normalizeHoursText(state);
  if (/^(open|closes)/.test(s) && !s.startsWith("opens")) return true;
  if (/^(closed|opens|temporarily closed|permanently closed)/.test(s)) return false;
  return null;
}

function fmtClock(min: number): string {
  if (min > 0 && min % 1440 === 0) return "12 AM";
  const h24 = Math.floor(min / 60) % 24;
  const mm = min % 60;
  return `${h24 % 12 === 0 ? 12 : h24 % 12}${mm ? `:${String(mm).padStart(2, "0")}` : ""} ${h24 < 12 ? "AM" : "PM"}`;
}

/** "Open 24 hours, 7 days a week" or "Mon–Fri 9 AM–6 PM; Sat–Sun closed". */
function describeHours(h: Pick<Hours, "periods" | "daysKnown">): string {
  const order = [1, 2, 3, 4, 5, 6, 0];
  const label = (d: number): string => {
    if (!h.daysKnown.includes(d)) return "hours unknown";
    const ps = h.periods.filter((p) => p.d === d);
    if (ps.length === 0) return "closed";
    if (ps.some((p) => p.open === 0 && p.close >= 1440)) return "open 24 hours";
    return ps.map((p) => `${fmtClock(p.open)}–${fmtClock(p.close)}`).join(", ");
  };
  const labels = order.map(label);
  if (labels.every((l) => l === "open 24 hours")) return "Open 24 hours, 7 days a week";
  const groups: string[] = [];
  for (let i = 0; i < 7; ) {
    let j = i;
    while (j + 1 < 7 && labels[j + 1] === labels[i]) j++;
    const a = DAY_SHORT[order[i] ?? 0];
    const b = DAY_SHORT[order[j] ?? 0];
    groups.push(`${i === j ? a : `${a}–${b}`} ${labels[i]}`);
    i = j + 1;
  }
  return groups.join("; ");
}

// =============================================================================================
// City records
// =============================================================================================
type Kind = "pharmacy" | "urgent_care" | "parking" | "pet_boarding" | "hotel";
const KIND_LABEL: Record<Kind, string> = { pharmacy: "Pharmacy", urgent_care: "Urgent care clinic", parking: "Parking", pet_boarding: "Pet boarding", hotel: "Hotel" };
/** How fast a fact of this kind goes stale (hours, rates). Feeds the staleness score; valid_to forces a re-check. */
const HALF_LIFE_DAYS: Record<Kind | "other", number> = { pharmacy: 90, urgent_care: 60, parking: 30, pet_boarding: 90, hotel: 30, other: 30 };

interface CityFields {
  id: string;
  name: string;
  kind: Kind | "other";
  category: string;
  address: string;
  lat: number;
  lng: number;
  hours: Hours;
  sourceUrl: string;
  source: "synthetic" | "apify";
  runId: string;
  datasetId: string;
  fetchedAt: Date;
  extra?: Record<string, pine.MetadataValue>;
  notes?: string;
}

/** The city record schema: name, kind, geo_cell, hours_struct, source_url, run_id, dataset_id, fetched_at, valid_to, half_life_days (+ helpers for filters). */
function cityRecord(c: CityFields): pine.PineconeRecord {
  const validTo = new Date(c.fetchedAt.getTime() + VALID_DAYS * 86_400_000);
  const text = `${c.name}. ${c.kind === "other" ? c.category : KIND_LABEL[c.kind]} at ${c.address}. ${describeHours(c.hours)}.${c.notes ? ` ${c.notes}` : ""}`;
  return {
    _id: c.id,
    rid: c.id, // a copy of _id, so a search can be restricted to fused candidates with {rid: {$in: [...]}}
    text,
    name: c.name,
    kind: c.kind,
    category: c.category,
    address: c.address,
    lat: c.lat,
    lng: c.lng,
    geo_cell: geohash(c.lat, c.lng, 6),
    distance_m: distanceM(HOSPITAL.lat, HOSPITAL.lng, c.lat, c.lng),
    hours_struct: hoursJson(c.hours),
    open_24_7: c.hours.alwaysOpen,
    tz: c.hours.tz,
    source: c.source,
    synthetic: c.source === "synthetic",
    source_url: c.sourceUrl,
    run_id: c.runId,
    dataset_id: c.datasetId,
    fetched_at: c.fetchedAt.toISOString(),
    fetched_at_ts: Math.floor(c.fetchedAt.getTime() / 1000),
    valid_to: validTo.toISOString(),
    valid_to_ts: Math.floor(validTo.getTime() / 1000),
    half_life_days: HALF_LIFE_DAYS[c.kind],
    ...(c.extra ?? {}),
  };
}

// --- 40 synthetic records near the demo hospital. Fictional names, flagged synthetic:true. --------------
// Near-duplicates are deliberate: store numbers that differ by a transposition (#4521 vs #4512), one brand at two
// sites, "Lot 7A" vs "Lot 7B", "Lakeshore Urgent Care" vs "Lakeshore Walk-In Clinic".
interface Synth {
  id: string;
  name: string;
  kind: Kind;
  address: string;
  area: string;
  lat: number;
  lng: number;
  week: WeekSpec;
  notes: string;
}
const CORPUS: Synth[] = [
  { id: "syn-ph-01", name: "Lakefront Drug #4521", kind: "pharmacy", address: "401 E Ontario St", area: "Streeterville", lat: 41.8931, lng: -87.6178, week: { all: [0, 24] }, notes: "Drive-thru prescription pickup; pharmacist on duty around the clock." },
  { id: "syn-ph-02", name: "Lakefront Drug #4512", kind: "pharmacy", address: "1 E Chicago Ave", area: "Near North Side", lat: 41.8966, lng: -87.6278, week: { all: [7, 22] }, notes: "Photo printing and flu shots." },
  { id: "syn-ph-03", name: "Lakefront Drug Express", kind: "pharmacy", address: "680 N Lake Shore Dr (lobby)", area: "Streeterville", lat: 41.894, lng: -87.617, week: { wk: [9, 18], we: null }, notes: "Prescription pickup counter only." },
  { id: "syn-ph-04", name: "Streeterville Night Owl Pharmacy", kind: "pharmacy", address: "233 E Erie St", area: "Streeterville", lat: 41.8939, lng: -87.6213, week: { all: [0, 24] }, notes: "Pharmacist on duty overnight; urgent prescriptions filled at any hour." },
  { id: "syn-ph-05", name: "Night Owl Pharmacy – River North", kind: "pharmacy", address: "600 N Clark St", area: "River North", lat: 41.8926, lng: -87.6311, week: { all: [8, 24] }, notes: "Late-night counter until midnight." },
  { id: "syn-ph-06", name: "Huron Apothecary & Compounding", kind: "pharmacy", address: "222 E Huron St", area: "Streeterville", lat: 41.8947, lng: -87.6215, week: { wk: [9, 18], we: null }, notes: "Compounding pharmacy; no walk-in vaccines." },
  { id: "syn-ph-07", name: "Kowalczyk Family Pharmacy", kind: "pharmacy", address: "1100 N State St", area: "Gold Coast", lat: 41.9017, lng: -87.6282, week: { wk: [9, 19], sat: [9, 19], sun: null }, notes: "Independent pharmacy; Polish and English spoken." },
  { id: "syn-ph-08", name: "Gold Coast Rx", kind: "pharmacy", address: "1000 N Rush St", area: "Gold Coast", lat: 41.9006, lng: -87.6268, week: { all: [8, 21] }, notes: "Free local prescription delivery." },
  { id: "syn-ph-09", name: "MedMart Pharmacy – Superior St", kind: "pharmacy", address: "300 E Superior St", area: "Streeterville", lat: 41.8957, lng: -87.6197, week: { all: [0, 24] }, notes: "Next to the hospital campus." },
  { id: "syn-ph-10", name: "MedMart Pharmacy – Grand Ave", kind: "pharmacy", address: "150 E Grand Ave", area: "Streeterville", lat: 41.8916, lng: -87.6235, week: { wk: [7, 23], sat: [7, 23], sun: [9, 21] }, notes: "Pharmacy and convenience store." },
  { id: "syn-uc-01", name: "MedNow Immediate Care – Streeterville", kind: "urgent_care", address: "211 E Ontario St", area: "Streeterville", lat: 41.8931, lng: -87.6219, week: { all: [8, 20] }, notes: "Walk-ins welcome; X-ray on site." },
  { id: "syn-uc-02", name: "MedNow Immediate Care – River North", kind: "urgent_care", address: "401 N Wells St", area: "River North", lat: 41.889, lng: -87.634, week: { wk: [8, 20], we: [9, 17] }, notes: "Walk-ins welcome; online check-in." },
  { id: "syn-uc-03", name: "Lakeshore Urgent Care", kind: "urgent_care", address: "500 N Lake Shore Dr", area: "Streeterville", lat: 41.891, lng: -87.6165, week: { all: [7, 23] }, notes: "Stitches, sprains, minor burns and fractures; open late every night." },
  { id: "syn-uc-04", name: "Lakeshore Walk-In Clinic", kind: "urgent_care", address: "850 N Lake Shore Dr", area: "Streeterville", lat: 41.8973, lng: -87.6168, week: { wk: [9, 17], we: null }, notes: "Vaccines and physicals; no X-ray." },
  { id: "syn-uc-05", name: "Erie Street Urgent Care", kind: "urgent_care", address: "160 E Erie St", area: "Streeterville", lat: 41.8939, lng: -87.6239, week: { all: [9, 21] }, notes: "Walk-in care for adults and children over 2." },
  { id: "syn-uc-06", name: "QuickCare Kids Pediatric Urgent Care", kind: "urgent_care", address: "30 E Oak St", area: "Gold Coast", lat: 41.9008, lng: -87.6268, week: { wk: [16, 22], we: [10, 18] }, notes: "Children and teens only; pediatricians on staff." },
  { id: "syn-uc-07", name: "Ontario Express Care", kind: "urgent_care", address: "30 W Ontario St", area: "River North", lat: 41.893, lng: -87.629, week: { wk: [8, 18], sat: [8, 18], sun: null }, notes: "Sports physicals and drug testing." },
  { id: "syn-uc-08", name: "Gold Coast Physicians Walk-In", kind: "urgent_care", address: "1150 N Dearborn St", area: "Gold Coast", lat: 41.903, lng: -87.6297, week: { wk: [8, 17], sat: [9, 13], sun: null }, notes: "Primary care practice with walk-in hours." },
  { id: "syn-pk-01", name: "Huron-Superior Garage (Lot 7B)", kind: "parking", address: "222 E Huron St", area: "Streeterville", lat: 41.895, lng: -87.6217, week: { all: [0, 24] }, notes: "Patient and visitor rates for the hospital; height limit 6 ft 8 in." },
  { id: "syn-pk-02", name: "Erie-Ontario Self Park", kind: "parking", address: "259 E Erie St", area: "Streeterville", lat: 41.8936, lng: -87.6206, week: { all: [0, 24] }, notes: "Self-park; card payment only." },
  { id: "syn-pk-03", name: "Fairbanks Court Parking", kind: "parking", address: "550 N Fairbanks Ct", area: "Streeterville", lat: 41.892, lng: -87.6205, week: { all: [6, 24] }, notes: "Closed overnight; no in-and-out privileges." },
  { id: "syn-pk-04", name: "St. Clair Street Valet Garage", kind: "parking", address: "711 N St Clair St", area: "Streeterville", lat: 41.8954, lng: -87.6229, week: { all: [0, 24] }, notes: "Valet only." },
  { id: "syn-pk-05", name: "Lake Shore Park Underground Garage", kind: "parking", address: "808 N Lake Shore Dr", area: "Streeterville", lat: 41.8975, lng: -87.6175, week: { all: [0, 24] }, notes: "Underground; EV charging." },
  { id: "syn-pk-06", name: "Superior Street Lot 7A", kind: "parking", address: "320 E Superior St", area: "Streeterville", lat: 41.8958, lng: -87.619, week: { all: [5, 23] }, notes: "Surface lot; pay at the kiosk." },
  { id: "syn-pk-07", name: "Streeterville Hospital Visitor Parking", kind: "parking", address: "222 E Superior St", area: "Streeterville", lat: 41.8958, lng: -87.6215, week: { all: [0, 24] }, notes: "Discounted rate with hospital validation at the information desk." },
  { id: "syn-pk-08", name: "Grand-Illinois Garage", kind: "parking", address: "155 E Illinois St", area: "Streeterville", lat: 41.8906, lng: -87.6237, week: { all: [0, 24] }, notes: "Monthly and daily parking." },
  { id: "syn-pb-01", name: "Lakefront Pet Lodge", kind: "pet_boarding", address: "455 E Illinois St", area: "Streeterville", lat: 41.8906, lng: -87.615, week: { all: [7, 19] }, notes: "Overnight dog and cat boarding; drop-off and pickup during open hours." },
  { id: "syn-pb-02", name: "Lakefront Pet Lodge – West Loop", kind: "pet_boarding", address: "1000 W Washington Blvd", area: "West Loop", lat: 41.8829, lng: -87.6527, week: { all: [6, 20] }, notes: "Overnight dog boarding and daycare." },
  { id: "syn-pb-03", name: "Wagging Tails Boarding (Gold Coast)", kind: "pet_boarding", address: "1000 N Clark St", area: "Gold Coast", lat: 41.9006, lng: -87.6312, week: { wk: [7, 19], sat: [7, 19], sun: [9, 17] }, notes: "Dogs only; vaccination records required." },
  { id: "syn-pb-04", name: "Paws on Ohio Overnight Boarding", kind: "pet_boarding", address: "230 E Ohio St", area: "Streeterville", lat: 41.8923, lng: -87.6215, week: { all: [0, 24] }, notes: "Staffed 24 hours; late-night and emergency drop-off available." },
  { id: "syn-pb-05", name: "Kitty Corner Cat Hotel", kind: "pet_boarding", address: "712 N Rush St", area: "Near North Side", lat: 41.8952, lng: -87.626, week: { all: [8, 18] }, notes: "Cats only; quiet private suites." },
  { id: "syn-pb-06", name: "River North Dog Hotel", kind: "pet_boarding", address: "400 N Orleans St", area: "River North", lat: 41.889, lng: -87.637, week: { all: [6, 21] }, notes: "Dog boarding and grooming." },
  { id: "syn-pb-07", name: "Streeterville Vet & Boarding", kind: "pet_boarding", address: "400 E Ohio St", area: "Streeterville", lat: 41.8923, lng: -87.618, week: { wk: [8, 18], sat: [8, 18], sun: null }, notes: "Veterinary clinic with boarding for current patients." },
  { id: "syn-ht-01", name: "The Huron Plaza Hotel", kind: "hotel", address: "245 E Huron St", area: "Streeterville", lat: 41.8947, lng: -87.6208, week: { all: [0, 24] }, notes: "24-hour front desk; one block from the hospital." },
  { id: "syn-ht-02", name: "Huron Suites Streeterville", kind: "hotel", address: "330 E Huron St", area: "Streeterville", lat: 41.8947, lng: -87.619, week: { all: [0, 24] }, notes: "Extended-stay suites with kitchens." },
  { id: "syn-ht-03", name: "Lake Shore Medical Guest House", kind: "hotel", address: "211 E Superior St", area: "Streeterville", lat: 41.8957, lng: -87.6218, week: { all: [0, 24] }, notes: "Discounted rooms for patients' families; ask for the hospital rate." },
  { id: "syn-ht-04", name: "Ontario Place Inn & Suites", kind: "hotel", address: "160 E Ontario St", area: "Streeterville", lat: 41.893, lng: -87.624, week: { all: [0, 24] }, notes: "Free breakfast." },
  { id: "syn-ht-05", name: "Erie Tower Hotel Chicago", kind: "hotel", address: "440 E Erie St", area: "Streeterville", lat: 41.8939, lng: -87.616, week: { all: [0, 24] }, notes: "Lake views; rooftop bar." },
  { id: "syn-ht-06", name: "Magnificent Mile Budget Inn", kind: "hotel", address: "600 N Michigan Ave", area: "Near North Side", lat: 41.8925, lng: -87.6244, week: { all: [0, 24] }, notes: "Budget rooms on the Magnificent Mile." },
  { id: "syn-ht-07", name: "Streeterville Family Hospitality House", kind: "hotel", address: "301 E Chestnut St", area: "Streeterville", lat: 41.8982, lng: -87.6195, week: { all: [9, 21] }, notes: "Free or low-cost lodging for families of hospitalized patients." },
];
const SYNTH_FETCHED_AT = new Date("2026-11-29T00:00:00Z");
const synthRecord = (s: Synth) =>
  cityRecord({
    id: s.id,
    name: s.name,
    kind: s.kind,
    category: KIND_LABEL[s.kind],
    address: `${s.address}, Chicago, IL (${s.area})`,
    lat: s.lat,
    lng: s.lng,
    hours: weekHours(s.week),
    sourceUrl: `synthetic:bg-spike/${s.id}`,
    source: "synthetic",
    runId: "synthetic",
    datasetId: "synthetic",
    fetchedAt: SYNTH_FETCHED_AT,
    notes: s.notes,
  });
const NAME_OF = new Map(CORPUS.map((s) => [s.id, s.name]));

interface Query {
  id: string;
  type: "exact" | "need";
  text: string;
  /** Acceptable answers. Exact-name queries have exactly one. */
  gold: string[];
}
const QUERIES: Query[] = [
  { id: "E1", type: "exact", text: "Lakefront Drug #4512", gold: ["syn-ph-02"] },
  { id: "E2", type: "exact", text: "Kowalczyk Family Pharmacy", gold: ["syn-ph-07"] },
  { id: "E3", type: "exact", text: "Night Owl Pharmacy River North", gold: ["syn-ph-05"] },
  { id: "E4", type: "exact", text: "MedNow Immediate Care River North", gold: ["syn-uc-02"] },
  { id: "E5", type: "exact", text: "Superior Street Lot 7A", gold: ["syn-pk-06"] },
  { id: "E6", type: "exact", text: "Huron Suites Streeterville", gold: ["syn-ht-02"] },
  { id: "E7", type: "exact", text: "Paws on Ohio", gold: ["syn-pb-04"] },
  { id: "E8", type: "exact", text: "Lakeshore Walk-In Clinic", gold: ["syn-uc-04"] },
  { id: "E9", type: "exact", text: "MedMart Pharmacy Grand Ave", gold: ["syn-ph-10"] },
  { id: "E10", type: "exact", text: "Lakefront Pet Lodge West Loop", gold: ["syn-pb-02"] },
  { id: "N1", type: "need", text: "24 hour pharmacy near Northwestern Memorial Hospital", gold: ["syn-ph-01", "syn-ph-04", "syn-ph-09"] },
  { id: "N2", type: "need", text: "pharmacist available at 3 am to fill an urgent prescription", gold: ["syn-ph-01", "syn-ph-04", "syn-ph-09"] },
  { id: "N3", type: "need", text: "parking garage open all night near the hospital", gold: ["syn-pk-01", "syn-pk-02", "syn-pk-04", "syn-pk-05", "syn-pk-07", "syn-pk-08"] },
  { id: "N4", type: "need", text: "parking discount with hospital validation", gold: ["syn-pk-07", "syn-pk-01"] },
  { id: "N5", type: "need", text: "dog boarding tonight with late-night drop-off", gold: ["syn-pb-04"] },
  { id: "N6", type: "need", text: "somewhere to board our cat", gold: ["syn-pb-05", "syn-pb-01"] },
  { id: "N7", type: "need", text: "urgent care open late tonight for stitches", gold: ["syn-uc-03", "syn-uc-05"] },
  { id: "N8", type: "need", text: "pediatric urgent care for my daughter", gold: ["syn-uc-06"] },
  { id: "N9", type: "need", text: "hotel within walking distance of Northwestern Memorial for family", gold: ["syn-ht-01", "syn-ht-02", "syn-ht-03", "syn-ht-07"] },
  { id: "N10", type: "need", text: "free or low-cost lodging for families of hospital patients", gold: ["syn-ht-07", "syn-ht-03"] },
];

// =============================================================================================
// Fusion and scoring
// =============================================================================================
interface Ranked {
  id: string;
  score: number;
  ranks: Array<number | null>;
}

/** Reciprocal rank fusion: score(d) = Σ 1/(k + rank). Ties go to the better best rank, then to the dense rank. */
function rrf(lists: ReadonlyArray<ReadonlyArray<{ id: string }>>, k = RRF_K): Ranked[] {
  const m = new Map<string, Ranked>();
  lists.forEach((list, li) =>
    list.forEach((h, i) => {
      const r = m.get(h.id) ?? { id: h.id, score: 0, ranks: lists.map(() => null) };
      r.score += 1 / (k + i + 1);
      r.ranks[li] = i + 1;
      m.set(h.id, r);
    }),
  );
  const best = (r: Ranked) => Math.min(...r.ranks.map((x) => x ?? Number.POSITIVE_INFINITY));
  return [...m.values()].sort((a, b) => b.score - a.score || best(a) - best(b) || (a.ranks[0] ?? 99) - (b.ranks[0] ?? 99) || a.id.localeCompare(b.id));
}

type Arm = "dense" | "sparse" | "rrf" | "rrf_rerank_on_disagree" | "rrf_rerank_on_disagree_standalone" | "rrf_always_rerank";
const ARMS: Arm[] = ["dense", "sparse", "rrf", "rrf_rerank_on_disagree", "rrf_rerank_on_disagree_standalone", "rrf_always_rerank"];
interface PerQuery {
  id: string;
  type: Query["type"];
  text: string;
  disagree: boolean;
  ranks: Record<Arm, number | null>;
  top1: Record<Arm, string>;
  /** How close each index came to flipping its top hit: score(top1) − score(top2), and score(top2)/score(top1). */
  margins: { dense: number | null; denseRatio: number | null; sparse: number | null; sparseRatio: number | null };
}

const gap = (hits: readonly pine.SearchHit[]) => (hits[0] && hits[1] ? r3(hits[0].score - hits[1].score) : null);
const ratio = (hits: readonly pine.SearchHit[]) => (hits[0] && hits[1] && hits[0].score > 0 ? r3(hits[1].score / hits[0].score) : null);
const median = (xs: readonly number[]) => (xs.length ? r3([...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] ?? Number.NaN) : null);

const rankOf = (ids: readonly string[], gold: readonly string[]): number | null => {
  const i = ids.findIndex((id) => gold.includes(id));
  return i < 0 ? null : i + 1;
};

function metrics(rows: readonly PerQuery[], arm: Arm) {
  const f = (xs: readonly PerQuery[]) => ({
    n: xs.length,
    top1: xs.filter((x) => x.ranks[arm] === 1).length,
    hit3: xs.filter((x) => (x.ranks[arm] ?? 99) <= 3).length,
    mrr: r3(xs.reduce((s, x) => s + (x.ranks[arm] ? 1 / (x.ranks[arm] ?? 1) : 0), 0) / Math.max(1, xs.length)),
  });
  return { all: f(rows), exact: f(rows.filter((r) => r.type === "exact")), need: f(rows.filter((r) => r.type === "need")) };
}

// =============================================================================================
// Phase: pinecone
// =============================================================================================
async function waitSearchable(index: string, ns: string, n: number, timeoutMs = 90_000) {
  const t0 = performance.now();
  let polls = 0;
  let seen = 0;
  while (performance.now() - t0 < timeoutMs) {
    // Every synthetic text contains "Chicago, IL", so even the sparse index returns all of them once they are visible.
    const r = await pine.search(index, ns, { text: "Chicago IL", topK: 50, fields: ["name"] }, { actor: ACTOR });
    polls++;
    seen = r.hits.length;
    if (seen >= n) return { visibleMs: Math.round(performance.now() - t0), polls, seen };
    await sleep(500);
  }
  return { visibleMs: -1, polls, seen };
}

async function describeRaw(name: string) {
  const r = await call<Record<string, unknown>>(pine.PINECONE_PROVIDER, `/indexes/${name}`, {
    actor: ACTOR,
    label: `describe ${name} (raw)`,
    headers: { "X-Pinecone-Api-Version": pine.PINECONE_API_VERSION },
  });
  const e = (r.data.embed ?? {}) as Record<string, unknown>;
  return {
    vector_type: r.data.vector_type ?? null,
    metric: r.data.metric ?? null,
    dimension: r.data.dimension ?? null,
    embed: { model: e.model, metric: e.metric, vector_type: e.vector_type, field_map: e.field_map, read_parameters: e.read_parameters, write_parameters: e.write_parameters },
  };
}

async function phasePinecone(): Promise<void> {
  console.log("\nPinecone: indexes (create-for-model through the gateway)");
  const indexes: Record<string, unknown> = {};
  for (const [name, model] of [
    [SPARSE, SPARSE_MODEL],
    [DENSE, DENSE_MODEL],
  ] as const) {
    const [ix, wallMs] = await timed(() => pine.ensureIndex(name, { model, fieldMap: { text: "text" }, tags: INDEX_TAGS, readyTimeoutMs: 180_000 }, { actor: ACTOR }));
    indexes[name] = { created: ix.created, readyAfterMs: Math.round(ix.waitedMs), wallMs: Math.round(wallMs), state: ix.state, host: "(resolved by the gateway)", ...(await describeRaw(name)) };
    console.log(`  ✓ ${name}: ${JSON.stringify(indexes[name])}`);
  }

  console.log(`\nPinecone: upsert ${CORPUS.length} synthetic records → ${NS_EVAL}`);
  const records = CORPUS.map(synthRecord);
  const upsert: Record<string, unknown> = {};
  for (const name of [DENSE, SPARSE]) {
    const [r, ms] = await timed(() => pine.upsertRecords(name, NS_EVAL, records, { actor: ACTOR }));
    const vis = await waitSearchable(name, NS_EVAL, records.length);
    upsert[name] = { records: r.upserted, requests: r.requests, upsertMs: Math.round(ms), ...vis };
    console.log(`  ✓ ${name}: ${JSON.stringify(upsert[name])}`);
  }

  console.log(`\nPinecone: ${QUERIES.length} queries × ${PASSES} passes (dense-only vs dense+sparse RRF k=${RRF_K}, rerank when the top hits disagree)`);
  const ev = await evaluate({ ns: NS_EVAL, queries: QUERIES, names: NAME_OF, passes: PASSES, alwaysRerank: true });
  const result = { at: new Date().toISOString(), indexes, upsert, rrfK: RRF_K, topK: TOP_K, passes: PASSES, rerankModel: RERANK_MODEL, ...ev };
  save("pinecone.json", result);
  console.log(`\nSPIKE_JSON pinecone ${JSON.stringify({ indexes, upsert, accuracy: Object.fromEntries(ARMS.map((a) => [a, ev.accuracy[a]?.all])), latency: ev.latency, disagreements: ev.disagreements.length, rerankUnits: ev.rerankUnits })}`);
}

let rerankUnits = 0;
const canRerank = () => rerankUnits < RERANK_BUDGET;

/**
 * Dense-only vs dense+sparse RRF on `queries`. Accuracy comes from pass 1; latency from every pass.
 * alwaysRerank: pass 1 also reranks every query, to score "always rerank"; otherwise rerank only on disagreement.
 */
async function evaluate(opts: { ns: string; queries: readonly Query[]; names: ReadonlyMap<string, string>; passes: number; alwaysRerank: boolean }) {
  const { ns, queries, names, passes } = opts;
  let rerankSkipped = 0;
  const unitsBefore = rerankUnits;
  const lat = {
    dense: [] as number[],
    sparse: [] as number[],
    rrf: [] as number[],
    rrf_rerank_on_disagree: [] as number[],
    rrf_always_rerank: [] as number[],
    integrated_rerank_call: [] as number[],
    standalone_rerank_call: [] as number[],
  };
  const per: PerQuery[] = [];
  const disagreements: string[] = [];
  const arms = opts.alwaysRerank ? ARMS : ARMS.filter((a) => a !== "rrf_always_rerank");
  for (let pass = 1; pass <= passes; pass++) {
    for (const q of queries) {
      const [d1, msDense] = await timed(() => pine.search(DENSE, ns, { text: q.text, topK: TOP_K, fields: FIELDS }, { actor: ACTOR }));
      lat.dense.push(msDense);

      const t0 = performance.now();
      const [[d], [s, msS]] = await Promise.all([
        timed(() => pine.search(DENSE, ns, { text: q.text, topK: TOP_K, fields: FIELDS }, { actor: ACTOR })),
        timed(() => pine.search(SPARSE, ns, { text: q.text, topK: TOP_K, fields: FIELDS }, { actor: ACTOR })),
      ]);
      const fused = rrf([d.hits, s.hits]);
      const msRrf = performance.now() - t0;
      lat.sparse.push(msS);
      lat.rrf.push(msRrf);
      const disagree = d.hits.length > 0 && s.hits.length > 0 && d.hits[0]?.id !== s.hits[0]?.id;
      if (pass === 1 && disagree) disagreements.push(q.id);
      const cand = fused.slice(0, TOP_K).map((f) => f.id);

      // Integrated rerank: one search on the dense index restricted to the fused candidates, reranked server-side.
      // With alwaysRerank, pass 1 reranks every query (to score "always rerank"); otherwise only on disagreement.
      let integrated: string[] | null = null;
      if ((pass === 1 && opts.alwaysRerank) || disagree) {
        if (canRerank()) {
          const [ir, msIr] = await timed(() =>
            pine.search(
              DENSE,
              ns,
              { text: q.text, topK: cand.length, filter: { rid: { $in: cand } }, fields: FIELDS, rerank: { model: RERANK_MODEL, rankFields: ["text"], topN: cand.length } },
              { actor: ACTOR },
            ),
          );
          rerankUnits += ir.usage.rerankUnits;
          integrated = ir.hits.map((h) => h.id);
          if (integrated.length < cand.length) console.log(`  ! ${q.id}: integrated rerank returned ${integrated.length}/${cand.length} candidates`);
          lat.integrated_rerank_call.push(msIr);
          if (pass === 1 && opts.alwaysRerank) lat.rrf_always_rerank.push(msRrf + msIr);
          lat.rrf_rerank_on_disagree.push(msRrf + (disagree ? msIr : 0));
        } else {
          rerankSkipped++;
          lat.rrf_rerank_on_disagree.push(msRrf);
        }
      } else {
        lat.rrf_rerank_on_disagree.push(msRrf);
      }

      // Standalone /rerank over the same candidates, on disagreements in pass 1, for comparison.
      let standalone: string[] | null = null;
      if (pass === 1 && disagree && canRerank()) {
        const texts = new Map([...d.hits, ...s.hits].map((h) => [h.id, String(h.fields.text ?? "")]));
        const docs = cand.map((id) => texts.get(id) ?? "");
        const [sr, msSr] = await timed(() => pine.rerank(q.text, docs, { model: RERANK_MODEL, topN: docs.length, actor: ACTOR }));
        rerankUnits += sr.rerankUnits;
        standalone = sr.results.map((x) => cand[x.index] ?? "");
        lat.standalone_rerank_call.push(msSr);
      }

      if (pass === 1) {
        const lists: Record<Arm, string[]> = {
          dense: d1.hits.map((h) => h.id),
          sparse: s.hits.map((h) => h.id),
          rrf: cand,
          rrf_rerank_on_disagree: disagree && integrated ? integrated : cand,
          rrf_rerank_on_disagree_standalone: disagree && standalone ? standalone : cand,
          rrf_always_rerank: integrated ?? cand,
        };
        const row: PerQuery = {
          id: q.id,
          type: q.type,
          text: q.text,
          disagree,
          ranks: Object.fromEntries(ARMS.map((a) => [a, rankOf(lists[a], q.gold)])) as Record<Arm, number | null>,
          top1: Object.fromEntries(ARMS.map((a) => [a, names.get(lists[a][0] ?? "") ?? "(none)"])) as Record<Arm, string>,
          margins: { dense: gap(d1.hits), denseRatio: ratio(d1.hits), sparse: gap(s.hits), sparseRatio: ratio(s.hits) },
        };
        per.push(row);
        const mark = (a: Arm) => (row.ranks[a] === 1 ? "✓" : row.ranks[a] ? `@${row.ranks[a]}` : "✗");
        console.log(
          `  ${q.id.padEnd(4)} ${disagree ? "≠" : "="} dense ${mark("dense").padEnd(3)} sparse ${mark("sparse").padEnd(3)} rrf ${mark("rrf").padEnd(3)} ` +
            `rrf+rr ${mark("rrf_rerank_on_disagree").padEnd(3)} rrf+/rerank ${mark("rrf_rerank_on_disagree_standalone").padEnd(3)}` +
            `${opts.alwaysRerank ? ` always-rr ${mark("rrf_always_rerank").padEnd(3)}` : ""} ` +
            `top2/top1 dense ${row.margins.denseRatio ?? "-"} sparse ${row.margins.sparseRatio ?? "-"} | ${q.text} → dense: ${row.top1.dense} · sparse: ${row.top1.sparse}`,
        );
      }
    }
  }

  const accuracy: Partial<Record<Arm, ReturnType<typeof metrics>>> = Object.fromEntries(arms.map((a) => [a, metrics(per, a)]));
  const latency = Object.fromEntries(Object.entries(lat).filter(([, v]) => v.length > 0).map(([k, v]) => [k, stats(v)]));
  const spent = rerankUnits - unitsBefore;
  console.log("\n  top-1 accuracy (all / exact names / needs), MRR@10:");
  for (const a of arms) {
    const m = accuracy[a];
    if (m) console.log(`    ${a.padEnd(34)} ${m.all.top1}/${m.all.n}  ${m.exact.top1}/${m.exact.n}  ${m.need.top1}/${m.need.n}   hit@3 ${m.all.hit3}/${m.all.n}   MRR ${m.all.mrr}`);
  }
  console.log("  latency ms (wall, from the Sprite):");
  for (const [k, v] of Object.entries(latency)) console.log(`    ${k.padEnd(34)} ${JSON.stringify(v)}`);
  console.log(`  disagreements (dense top-1 ≠ sparse top-1): ${disagreements.length}/${queries.length} [${disagreements.join(", ")}]; rerank units spent: ${spent}${rerankSkipped ? `; skipped ${rerankSkipped} (budget)` : ""}`);
  // Separation of the top hit, by query type: a ratio near 1 means the runner-up nearly won.
  const sep = (t: Query["type"], k: "denseRatio" | "sparseRatio") => {
    const xs = per.filter((p) => p.type === t).map((p) => p.margins[k]).filter((x): x is number => x !== null);
    return { median: median(xs), max: xs.length ? r3(Math.max(...xs)) : null };
  };
  const separation = {
    exact: { dense: sep("exact", "denseRatio"), sparse: sep("exact", "sparseRatio") },
    need: { dense: sep("need", "denseRatio"), sparse: sep("need", "sparseRatio") },
  };
  console.log(`  top2/top1 score ratio (median, worst): ${JSON.stringify(separation)}`);
  return { accuracy, latency, disagreements, rerankUnits: spent, rerankSkipped, separation, perQuery: per };
}

// --- Stress set: 36 same-brand chain stores told apart only by store number or street address ------------
// Every query has a confuser: a store number that differs by one digit pair (#4512 vs #4521) or an address on the
// same street with permuted digits (1531 vs 1351 N Wells St). Real chains look like this (dozens of stores per city).
const STRESS_SITES: ReadonlyArray<readonly [string, string, number, number]> = [
  ["1531 N Wells St", "Old Town", 41.9105, -87.6346],
  ["1351 N Wells St", "Old Town", 41.907, -87.6346],
  ["2015 W Division St", "Wicker Park", 41.9033, -87.6782],
  ["2105 W Division St", "Wicker Park", 41.9033, -87.68],
  ["3130 N Lincoln Ave", "Roscoe Village", 41.9393, -87.6724],
  ["3310 N Lincoln Ave", "Roscoe Village", 41.9423, -87.6712],
  ["2828 N Broadway", "Lakeview", 41.9336, -87.644],
  ["2882 N Broadway", "Lakeview", 41.9346, -87.6443],
  ["600 W Diversey Pkwy", "Lincoln Park", 41.9325, -87.644],
  ["1200 N Clark St", "Gold Coast", 41.9038, -87.6313],
  ["1020 N Clark St", "Gold Coast", 41.9009, -87.6312],
  ["4745 N Broadway", "Uptown", 41.9683, -87.6585],
  ["5401 N Clark St", "Andersonville", 41.98, -87.6684],
  ["1101 S Canal St", "South Loop", 41.8683, -87.6393],
  ["1111 S Wabash Ave", "South Loop", 41.8681, -87.626],
  ["1601 N Milwaukee Ave", "Wicker Park", 41.9104, -87.6772],
  ["1061 N Milwaukee Ave", "Noble Square", 41.9008, -87.6644],
  ["3201 N Clark St", "Lakeview", 41.9398, -87.6489],
  ["3021 N Clark St", "Lakeview", 41.937, -87.647],
  ["2350 N Lincoln Ave", "Lincoln Park", 41.925, -87.648],
  ["2530 N Lincoln Ave", "Lincoln Park", 41.9277, -87.65],
  ["1400 W Taylor St", "Little Italy", 41.8694, -87.6603],
  ["1040 W Taylor St", "Little Italy", 41.8694, -87.6537],
  ["3401 N Southport Ave", "Lakeview", 41.9428, -87.664],
  ["3104 N Southport Ave", "Lakeview", 41.938, -87.6638],
  ["4600 N Lincoln Ave", "Lincoln Square", 41.9654, -87.6849],
  ["4060 N Lincoln Ave", "North Center", 41.9555, -87.68],
  ["2200 W North Ave", "Bucktown", 41.9105, -87.682],
  ["2020 W North Ave", "Bucktown", 41.9105, -87.678],
  ["700 S Halsted St", "University Village", 41.8726, -87.647],
  ["770 S Halsted St", "University Village", 41.8715, -87.647],
  ["5050 N Broadway", "Uptown", 41.974, -87.6597],
  ["5005 N Broadway", "Uptown", 41.9733, -87.6595],
  ["1800 W Chicago Ave", "West Town", 41.8962, -87.6717],
  ["1080 W Chicago Ave", "West Town", 41.8962, -87.6545],
  ["2400 N Clark St", "Lincoln Park", 41.9254, -87.64],
];
/** Sites 0–23 are "Lakefront Drug #4501…#4524"; sites 24–35 are "MedMart Pharmacy #201…#212". */
const STRESS: Synth[] = STRESS_SITES.map(([address, area, lat, lng], i) => ({
  id: `stx-${String(i).padStart(2, "0")}`,
  name: i < 24 ? `Lakefront Drug #${4501 + i}` : `MedMart Pharmacy #${201 + i - 24}`,
  kind: "pharmacy",
  address,
  area,
  lat,
  lng,
  week: i % 3 === 0 ? { all: [0, 24] } : { all: [7, 22] },
  notes: i < 24 ? "Photo printing, flu shots and drive-thru." : "Pharmacy and convenience store.",
}));
const STRESS_NAMES = new Map(STRESS.map((s) => [s.id, `${s.name} (${s.address})`]));
const sx = (i: number) => [`stx-${String(i).padStart(2, "0")}`];
const STRESS_QUERIES: Query[] = [
  { id: "S1", type: "exact", text: "Lakefront Drug #4517", gold: sx(16) },
  { id: "S2", type: "exact", text: "Lakefront Drug store 4509", gold: sx(8) },
  { id: "S3", type: "exact", text: "Lakefront Drug #4521", gold: sx(20) },
  { id: "S4", type: "exact", text: "MedMart Pharmacy #207", gold: sx(30) },
  { id: "S5", type: "exact", text: "MedMart #211", gold: sx(34) },
  { id: "S6", type: "need", text: "Lakefront Drug 1351 N Wells St", gold: sx(1) },
  { id: "S7", type: "need", text: "pharmacy at 2882 N Broadway", gold: sx(7) },
  { id: "S8", type: "need", text: "Lakefront Drug 2105 W Division", gold: sx(3) },
  { id: "S9", type: "need", text: "MedMart 5050 N Broadway", gold: sx(31) },
  { id: "S10", type: "need", text: "3104 N Southport Ave pharmacy", gold: sx(24) },
];
const NS_STRESS = "spike-stress";

async function phaseStress(): Promise<void> {
  console.log(`\nPinecone stress: ${STRESS.length} chain stores → ${NS_STRESS}; ${STRESS_QUERIES.length} queries (S1–S5 by store number, S6–S10 by street address; "exact"/"need" columns below mean number/address)`);
  const records = STRESS.map(synthRecord);
  const upsert: Record<string, unknown> = {};
  for (const name of [DENSE, SPARSE]) {
    const [r, ms] = await timed(() => pine.upsertRecords(name, NS_STRESS, records, { actor: ACTOR }));
    upsert[name] = { records: r.upserted, upsertMs: Math.round(ms), ...(await waitSearchable(name, NS_STRESS, records.length)) };
  }
  console.log(`  upsert ${JSON.stringify(upsert)}`);
  const ev = await evaluate({ ns: NS_STRESS, queries: STRESS_QUERIES, names: STRESS_NAMES, passes: 1, alwaysRerank: false });
  save("pinecone-stress.json", { at: new Date().toISOString(), upsert, ...ev });
  console.log(`\nSPIKE_JSON stress ${JSON.stringify({ accuracy: Object.fromEntries(Object.entries(ev.accuracy).map(([a, m]) => [a, { all: m?.all, number: m?.exact, address: m?.need }])), disagreements: ev.disagreements.length, rerankUnits: ev.rerankUnits })}`);
}

// =============================================================================================
// Phase: store (the sommelier)
// =============================================================================================
interface ChargeEvent {
  eventTitle?: string;
  isOneTimeEvent?: boolean;
  isPrimaryEvent?: boolean;
  eventPriceUsd?: number;
  eventTieredPricingUsd?: Record<string, { tieredEventPriceUsd?: number } | undefined>;
}
interface PricingInfo {
  pricingModel?: string;
  pricePerUnitUsd?: number;
  minimalMaxTotalChargeUsd?: number | null;
  startedAt?: string;
  pricingPerEvent?: { actorChargeEvents?: Record<string, ChargeEvent> };
}
interface StoreItem {
  id?: string;
  name?: string;
  username?: string;
  title?: string;
  description?: string;
  readmeSummary?: string;
  isVerified?: boolean;
  notice?: string;
  categories?: string[];
  currentPricingInfo?: PricingInfo | null;
  stats?: { totalUsers30Days?: number; actorReviewRating?: number; actorReviewCount?: number } | null;
  inputSchema?: { properties?: Record<string, { type?: string }> } | null;
}
interface ActDetails {
  minimalMaxTotalChargeUsd: number | null;
  defaultMemoryMbytes: number | null;
  defaultTimeoutSecs: number | null;
  isDeprecated: boolean;
}
interface Need {
  id: string;
  text: string;
  kind: Kind;
  /** What the sommelier searches for when the need phrase finds no places tool. */
  toolQuery: string;
}
const NEEDS: Need[] = [
  { id: "pharmacy_24h", text: "24 hour pharmacy", kind: "pharmacy", toolQuery: "google maps pharmacy" },
  { id: "hospital_parking", text: "hospital parking", kind: "parking", toolQuery: "google maps parking" },
  { id: "pet_boarding", text: "pet boarding", kind: "pet_boarding", toolQuery: "google maps pet boarding" },
  { id: "urgent_care_now", text: "urgent care open now", kind: "urgent_care", toolQuery: "google maps urgent care" },
  { id: "hotel_near_hospital", text: "hotel near hospital", kind: "hotel", toolQuery: "google maps hotel" },
];
/** Score weights: schema fit first, then reliability (users, rating), then price. Verification is nearly always 1. */
const W = { verified: 0.1, users: 0.2, rating: 0.15, price: 0.2, fit: 0.35 } as const;

const fullNameOf = (it: StoreItem) => `${it.username ?? "?"}/${it.name ?? "?"}`;
const storeMs: number[] = [];
const detailMs: number[] = [];

async function storeQuery(params: { search?: string; username?: string }): Promise<StoreItem[]> {
  const shown = params.search ? `"${params.search}"` : `username=${params.username}`;
  const [r, ms] = await timed(() =>
    callUrl<{ data?: { items?: StoreItem[] } }>("apify", apify.PUBLIC_STORE_URL, {
      // includeInputSchema=true requires limit ≤ 10 (Apify answers 400 invalid-parameter otherwise).
      query: { ...params, limit: 10, includeInputSchema: true },
      actor: ACTOR,
      label: `store search (public, no token) ${shown}`,
      summarize: (p) => `Apify Store: ${((p as { data?: { items?: unknown[] } }).data?.items ?? []).length} Actor(s) for ${shown}`,
    }),
  );
  storeMs.push(ms);
  return r.data.data?.items ?? [];
}

const actCache = new Map<string, ActDetails | null>();
/** Keyless GET /v2/acts/{id}: the minimum cap (minimalMaxTotalChargeUsd) and default memory aren't in the Store listing. */
async function actDetails(fullName: string): Promise<ActDetails | null> {
  if (actCache.has(fullName)) return actCache.get(fullName) ?? null;
  try {
    const [r, ms] = await timed(() =>
      callUrl<{ data?: { defaultRunOptions?: { memoryMbytes?: number; timeoutSecs?: number }; pricingInfos?: PricingInfo[]; isDeprecated?: boolean } }>(
        "apify",
        `https://api.apify.com/v2/acts/${fullName.replace("/", "~")}`,
        { actor: ACTOR, label: `actor details (public, no token) ${fullName}`, summarize: () => `Apify Actor details for ${fullName}` },
      ),
    );
    detailMs.push(ms);
    const d = r.data.data;
    const now = Date.now();
    const current = (d?.pricingInfos ?? []).filter((p) => !p.startedAt || Date.parse(p.startedAt) <= now).pop();
    const out: ActDetails = {
      minimalMaxTotalChargeUsd: typeof current?.minimalMaxTotalChargeUsd === "number" ? current.minimalMaxTotalChargeUsd : null,
      defaultMemoryMbytes: d?.defaultRunOptions?.memoryMbytes ?? null,
      defaultTimeoutSecs: d?.defaultRunOptions?.timeoutSecs ?? null,
      isDeprecated: d?.isDeprecated === true,
    };
    actCache.set(fullName, out);
    return out;
  } catch (err) {
    console.log(`  ! actor details for ${fullName}: ${(err as Error).message.slice(0, 120)}`);
    actCache.set(fullName, null);
    return null;
  }
}

/** Expected charge for one run of `results` results with every add-on off, at our tier's prices. */
function estimateUsd(p: PricingInfo | null | undefined, results: number, memGb: number): { usd: number | null; basis: string } {
  const model = p?.pricingModel ?? "UNKNOWN";
  if (model === "PAY_PER_EVENT") {
    let total = 0;
    const parts: string[] = [];
    for (const [name, e] of Object.entries(p?.pricingPerEvent?.actorChargeEvents ?? {})) {
      const price = e.eventTieredPricingUsd?.[APIFY_TIER]?.tieredEventPriceUsd ?? e.eventPriceUsd ?? 0;
      if (name === "apify-actor-start") {
        const n = Math.max(1, Math.ceil(memGb)); // "one event per GB, minimum one event"
        total += price * n;
        parts.push(`${n}×start@${price}`);
      } else if (e.isPrimaryEvent || name === "apify-default-dataset-item") {
        total += price * results;
        parts.push(`${results}×${name}@${price}`);
      }
    }
    return { usd: total, basis: `PPE ${APIFY_TIER}: ${parts.join(" + ")}` };
  }
  if (model === "FREE") {
    const total = (RUN_TIMEOUT_SECS / 3600) * memGb * CU_USD;
    return { usd: total, basis: `FREE Actor: platform usage ≤ ${RUN_TIMEOUT_SECS} s × ${memGb} GB × $${CU_USD}/CU (maxTotalChargeUsd does not cap it)` };
  }
  return { usd: null, basis: `${model}: not estimated` };
}

interface Card {
  fullName: string;
  title: string;
  score: number;
  parts: { verified: number; users: number; rating: number; price: number; fit: number };
  fitChecks: Record<string, boolean>;
  users30d: number;
  rating: number | null;
  reviews: number;
  pricingModel: string;
  estUsd: number | null;
  estBasis: string;
  minCapUsd: number | null | "unchecked";
  defaultMemoryMbytes: number | null;
  feasible: boolean;
  reasons: string[];
  foundBy: string[];
}

function schemaFit(it: StoreItem): { fit: number; checks: Record<string, boolean> } {
  const props = Object.keys(it.inputSchema?.properties ?? {});
  const has = (re: RegExp) => props.some((p) => re.test(p));
  const title = it.title ?? "";
  const text = `${title} ${it.description ?? ""} ${it.readmeSummary ?? ""}`;
  const checks = {
    // By title only: Store categories are noisy (measured: an Indeed jobs scraper is tagged PLACES, and a Japan-only
    // restaurant site is tagged MAPS_AND_LOCAL_BUSINESSES).
    placesTool: /google maps|\bmaps\b|\bplaces\b|local business/i.test(title) && !/\breviews?\b|\bphotos?\b|\bemails?\b/i.test(title),
    query: has(/^(searchStringsArray|query|queries|search|searchTerms?|keywords?|searchQuery)$/i),
    location: has(/^(locationQuery|location|locations|city|customGeolocation|latitude|lat|postalCode|boundingBox|polygon)$/i),
    resultLimit: has(/^(maxCrawledPlacesPerSearch|maxCrawledPlaces|maxPlaces\w*|maxResults|maxItems|num|limit)$/i),
    hoursInOutput: /opening hours|business hours|hours of operation/i.test(text),
    reviewsOff: !has(/review/i) || has(/^maxReviews$|^reviews$/i),
    contactsOff: !/contact details|\bemails?\b|\bleads?\b/i.test(title) && (!has(/contact|email/i) || has(/^scrapeContacts$/i)),
  };
  const frac = Object.values(checks).filter(Boolean).length / Object.keys(checks).length;
  // Without a places tool that returns hours, the rest of the schema cannot make it fit.
  return { fit: checks.placesTool && checks.hoursInOutput ? frac : Math.min(frac, 0.3), checks };
}

function scoreItem(it: StoreItem, det: ActDetails | null | undefined, foundBy: string[]): Card {
  const fullName = fullNameOf(it);
  const u30 = it.stats?.totalUsers30Days ?? 0;
  const n = it.stats?.actorReviewCount ?? 0;
  const r = it.stats?.actorReviewRating ?? 0;
  const bayes = (r * n + 4 * 20) / (n + 20); // shrink toward 4.0 with the weight of 20 reviews
  const verified = it.isVerified === true && (it.notice ?? "NONE") === "NONE" && !det?.isDeprecated ? 1 : 0;
  const users = clamp01(Math.log10(1 + u30) / Math.log10(1 + 50_000));
  const rating = clamp01((bayes - 3) / 2);
  const memGb = (det?.defaultMemoryMbytes ?? 1024) / 1024;
  const est = estimateUsd(it.currentPricingInfo, RESULT_LIMIT, memGb);
  const price = est.usd === null ? 0 : clamp01(1 - est.usd / RUN_CAP_USD);
  const { fit, checks } = schemaFit(it);
  const score = r3(W.verified * verified + W.users * users + W.rating * rating + W.price * price + W.fit * fit);
  const model = it.currentPricingInfo?.pricingModel ?? "UNKNOWN";
  const reasons: string[] = [];
  if (!verified) reasons.push("unverified, notice or deprecated");
  if (det === undefined) reasons.push("minimum cap unchecked");
  else if (det && det.minimalMaxTotalChargeUsd !== null && det.minimalMaxTotalChargeUsd > RUN_CAP_USD) reasons.push(`its minimum cap $${det.minimalMaxTotalChargeUsd} > our $${RUN_CAP_USD} (start refused: max-total-charge-usd-below-minimum)`);
  if (model === "FLAT_PRICE_PER_MONTH") reasons.push("monthly rental");
  if (est.usd === null) reasons.push("price unknown");
  else if (est.usd > RUN_CAP_USD) reasons.push(`expected ${usd(est.usd)} > cap`);
  if (fit < 0.99) reasons.push(`schema fit ${r3(fit)} (${Object.entries(checks).filter(([, v]) => !v).map(([k]) => k).join(", ")})`);
  return {
    fullName,
    title: it.title ?? "",
    score,
    parts: { verified, users: r3(users), rating: r3(rating), price: r3(price), fit: r3(fit) },
    fitChecks: checks,
    users30d: u30,
    rating: n > 0 ? r3(r) : null,
    reviews: n,
    pricingModel: model,
    estUsd: est.usd === null ? null : Number(est.usd.toFixed(6)),
    estBasis: est.basis,
    minCapUsd: det === undefined ? "unchecked" : (det?.minimalMaxTotalChargeUsd ?? null),
    defaultMemoryMbytes: det?.defaultMemoryMbytes ?? null,
    feasible: reasons.length === 0,
    reasons,
    foundBy,
  };
}

/** Input recipes the run phase knows how to fill: result limit 10, reviews, images and contacts off, no paid filters. */
type Geo = { lat: number; lng: number; radiusKm: number } | null;
const RECIPES: Record<string, { memoryMbytes: number; input: (query: string, limit: number, geo: Geo) => Record<string, unknown>; notes: string }> = {
  "scraperlink/google-maps-scraper": {
    // Its actorDefinition pins min = max = 128 MB; Apify clamped a 2048 MB request to 128 (options echo, run Gtn8zrRZ17VbvVcje).
    memoryMbytes: 128,
    input: (query, limit, geo) => ({
      query: [query],
      ...(geo ? { latitude: geo.lat, longitude: geo.lng, radiusKm: geo.radiusKm } : {}),
      num: limit, // the Actor's minimum is 10
      hl: "en",
      gl: "us",
      // Detail enrichment adds "richer hours" (service-specific hours such as the pharmacy counter vs the store) for
      // $0.25 per 1,000 places; reviews, images and Popular Times stay off.
      placeDetails: true,
      reviews: false,
      maxReviews: 0,
      includeImages: false,
      includeImageAuthors: false,
      maxImages: 0,
      popularTimes: false,
      skipClosedPlaces: false,
    }),
    notes: "placeDetails on (+$0.00025/place) for richer hours; reviews/images/popular times off; no contact enrichment exists",
  },
  "compass/google-maps-extractor": {
    memoryMbytes: 1024,
    input: (query, limit, geo) => ({
      searchStringsArray: [query],
      ...(geo ? { customGeolocation: { type: "Point", coordinates: [geo.lng, geo.lat], radiusKm: geo.radiusKm } } : {}),
      maxCrawledPlacesPerSearch: limit,
      language: "en",
      scrapeContacts: false,
      scrapePlaceDetailPage: false,
      scrapeTableReservationProvider: false,
      scrapeOrderOnline: false,
      includeWebResults: false,
      scrapeDirectories: false,
      maxQuestions: 0,
      maximumLeadsEnrichmentRecords: 0,
      skipClosedPlaces: false, // a filter would cost $0.001 per place
    }),
    notes: "contacts/leads/details off; no filters (each filter costs $0.001/place)",
  },
  "compass/crawler-google-places": {
    memoryMbytes: 4096,
    input: (query, limit, geo) => ({
      searchStringsArray: [query],
      ...(geo ? { customGeolocation: { type: "Point", coordinates: [geo.lng, geo.lat], radiusKm: geo.radiusKm } } : {}),
      maxCrawledPlacesPerSearch: limit,
      language: "en",
      maxReviews: 0,
      maxImages: 0,
      scrapeContacts: false,
      scrapePlaceDetailPage: false,
      maxQuestions: 0,
      includeWebResults: false,
      scrapeDirectories: false,
      scrapeTableReservationProvider: false,
      maximumLeadsEnrichmentRecords: 0,
      scrapeReviewsPersonalData: false,
      scrapeImageAuthors: false,
      skipClosedPlaces: false,
    }),
    notes: "needs maxTotalChargeUsd ≥ $0.50 (its minimum)",
  },
};

function printCard(i: number, c: Card) {
  const p = c.parts;
  console.log(
    `    ${i}. ${c.fullName.padEnd(46)} ${c.score.toFixed(3)} [V${p.verified} U${p.users.toFixed(2)} R${p.rating.toFixed(2)} P${p.price.toFixed(2)} F${p.fit.toFixed(2)}] ` +
      `${c.users30d} users/30d · ${c.rating ?? "-"}★ (${c.reviews}) · ${c.pricingModel} est ${usd(c.estUsd)} · min cap ${c.minCapUsd === null ? "none" : c.minCapUsd} · ` +
      `${c.feasible ? "feasible" : `NOT feasible: ${c.reasons.join("; ")}`} · via ${c.foundBy.join("+")}`,
  );
}

async function phaseStore(): Promise<void> {
  console.log(`\nApify Store sommelier (keyless public Store API; tier ${APIFY_TIER}; cap ${usd(RUN_CAP_USD)}/run; ${RESULT_LIMIT} results; weights ${JSON.stringify(W)})`);
  const siblings = new Map<string, StoreItem[]>();
  const needs: unknown[] = [];
  let chosen: Card | null = null;
  for (const need of NEEDS) {
    const pool = new Map<string, { item: StoreItem; foundBy: Set<string> }>();
    const add = (items: StoreItem[], how: string) => {
      for (const it of items) {
        const e = pool.get(fullNameOf(it)) ?? { item: it, foundBy: new Set<string>() };
        e.foundBy.add(how);
        pool.set(fullNameOf(it), e);
      }
    };
    const raw = await storeQuery({ search: need.text });
    add(raw, "need");
    const tool = await storeQuery({ search: need.toolQuery });
    add(tool, "tool");
    const prelim = () =>
      [...pool.values()].map((e) => ({ e, c: scoreItem(e.item, actCache.has(fullNameOf(e.item)) ? actCache.get(fullNameOf(e.item)) : undefined, [...e.foundBy]) })).sort((a, b) => b.c.score - a.c.score);
    // The same developers' other Store Actors: text search never ranks some of them (measured: compass/google-maps-extractor).
    for (const dev of uniq(prelim().slice(0, 3).map((x) => x.e.item.username ?? "")).filter(Boolean)) {
      if (!siblings.has(dev)) siblings.set(dev, await storeQuery({ username: dev }));
      add(siblings.get(dev) ?? [], `dev:${dev}`);
    }
    await mapLimit(prelim().slice(0, 6), 3, (x) => actDetails(fullNameOf(x.e.item)));
    const cards = prelim().map((x) => x.c);
    const ranked = [...cards].sort((a, b) => Number(b.feasible) - Number(a.feasible) || b.score - a.score);
    const rawCards = cards.filter((c) => c.foundBy.includes("need"));
    const rawPlaces = rawCards.filter((c) => c.fitChecks.placesTool).length;
    const rawBest = [...rawCards].sort((a, b) => b.score - a.score)[0];
    const bestAny = cards[0];
    console.log(`\n  need "${need.text}": raw phrase → ${raw.length} Actors, ${rawPlaces} places tool(s); best raw ${rawBest ? `${rawBest.fullName} ${rawBest.score} (fit ${rawBest.parts.fit})` : "-"}`);
    console.log(`    raw top 3: ${raw.slice(0, 3).map(fullNameOf).join(", ")} | tool "${need.toolQuery}" top 3: ${tool.slice(0, 3).map(fullNameOf).join(", ")}`);
    ranked.slice(0, 3).forEach((c, i) => printCard(i + 1, c));
    if (bestAny && !bestAny.feasible) console.log(`    best by score ignoring feasibility: ${bestAny.fullName} ${bestAny.score}, excluded: ${bestAny.reasons.join("; ")}`);
    needs.push({
      need,
      rawTop10: raw.map(fullNameOf),
      toolTop10: tool.map(fullNameOf),
      rawPlacesTools: rawPlaces,
      rawBest: rawBest ? { fullName: rawBest.fullName, score: rawBest.score, fit: rawBest.parts.fit } : null,
      poolSize: pool.size,
      cards: ranked.slice(0, 3),
      bestIgnoringFeasibility: bestAny ? { fullName: bestAny.fullName, score: bestAny.score, feasible: bestAny.feasible, reasons: bestAny.reasons } : null,
    });
    if (need.id === "pharmacy_24h") chosen = ranked.find((c) => c.feasible && RECIPES[c.fullName]) ?? null;
  }
  const out = {
    at: new Date().toISOString(),
    tier: APIFY_TIER,
    capUsd: RUN_CAP_USD,
    resultLimit: RESULT_LIMIT,
    weights: W,
    storeSearchLatencyMs: stats(storeMs),
    actorDetailsLatencyMs: stats(detailMs),
    storeCalls: storeMs.length,
    detailCalls: detailMs.length,
    needs,
    chosen,
  };
  save("store.json", out);
  console.log(`\n  Store search latency ${JSON.stringify(out.storeSearchLatencyMs)} over ${storeMs.length} calls; Actor details ${JSON.stringify(out.actorDetailsLatencyMs)}`);
  console.log(`  chosen for the live run: ${chosen ? `${chosen.fullName} (${chosen.score}, est ${usd(chosen.estUsd)})` : "none"}`);
  console.log(`\nSPIKE_JSON store ${JSON.stringify({ storeSearchLatencyMs: out.storeSearchLatencyMs, chosen: chosen?.fullName ?? null, top: (needs as Array<{ need: Need; cards: Card[] }>).map((n) => [n.need.id, n.cards.map((c) => `${c.fullName}:${c.score}:${c.feasible ? "ok" : "x"}`)]) })}`);
}

// =============================================================================================
// Phase: apify (one capped run) + city records + hours + memory
// =============================================================================================
interface RunGuard {
  runId: string;
  actorId: string;
  input: Record<string, unknown>;
  caps: apify.RunCaps;
  startRequestedAt: string;
  startAckMs: number;
  t0: number;
  /** Filled in once the first processing has the items: start request → items in hand, and the settled cost. */
  wallMs?: number;
  settle?: apify.CostSettlement;
}
interface RawRunFull {
  id: string;
  status: string;
  startedAt?: string;
  finishedAt?: string | null;
  defaultDatasetId?: string;
  stats?: Record<string, unknown> | null;
  options?: Record<string, unknown> | null;
  usageTotalUsd?: number;
  usageUsd?: Record<string, number> | null;
  chargedEventCounts?: Record<string, number> | null;
  pricingInfo?: PricingInfo | null;
}

function latLng(it: Item): [number, number] | null {
  const loc = (it.location ?? {}) as Item;
  const lat = num(loc.lat) ?? num(it.latitude) ?? num(it.lat);
  const lng = num(loc.lng) ?? num(it.longitude) ?? num(it.lng);
  return lat !== undefined && lng !== undefined ? [lat, lng] : null;
}
const categoryOf = (it: Item) => str(it.categoryName) ?? strings(it.categories)[0] ?? str(it.type) ?? "unknown";
const isPharmacy = (it: Item) => /pharmac|drug ?store|chemist/i.test([categoryOf(it), ...strings(it.categories)].join(" "));

function liveRecord(it: Item, ctx: { runId: string; datasetId: string; actorId: string; fetchedAt: Date }): { rec: pine.PineconeRecord; hours: ReturnType<typeof hoursFromItem> } | null {
  const name = str(it.title) ?? str(it.name);
  const ll = latLng(it);
  if (!name || !ll) return null;
  const address = str(it.address) ?? [str(it.street), str(it.city), str(it.state)].filter(Boolean).join(", ");
  const placeId = str(it.placeId) ?? str(it.place_id) ?? createHash("sha256").update(`${name}|${address}`).digest("hex").slice(0, 24);
  const hours = hoursFromItem(it, HOSPITAL.tz);
  const fetchedAt = str(it.scrapedAt) && !Number.isNaN(Date.parse(str(it.scrapedAt) ?? "")) ? new Date(str(it.scrapedAt) ?? "") : ctx.fetchedAt;
  const extra: Record<string, pine.MetadataValue> = { actor_id: ctx.actorId, place_id: placeId, query: LIVE_QUERY };
  const services = serviceHoursFromItem(it, HOSPITAL.tz);
  if (Object.keys(services).length > 0) extra.services = Object.keys(services);
  const counter = pharmacyService(services);
  if (counter) {
    // A "24 hour" store can have a pharmacy counter that closes; "open now" for a prescription must use this.
    extra.pharmacy_service = counter[0];
    extra.pharmacy_hours_struct = hoursJson(counter[1]);
    extra.pharmacy_open_24_7 = counter[1].alwaysOpen;
  }
  const phone = str(it.phone) ?? str(it.phoneUnformatted);
  if (phone) extra.phone = phone; // the business's public number
  const rating = num(it.totalScore) ?? num(it.rating);
  if (rating !== undefined) extra.rating = rating;
  const state = str(it.openingHoursState);
  if (state) extra.state_at_fetch = state;
  if (it.permanentlyClosed === true || it.temporarilyClosed === true) extra.closed_flag = true;
  const rec = cityRecord({
    id: `gm-${placeId}`,
    name,
    kind: isPharmacy(it) ? "pharmacy" : "other",
    category: categoryOf(it),
    address,
    lat: ll[0],
    lng: ll[1],
    hours,
    sourceUrl: str(it.googleMapsUrl) ?? str(it.url) ?? `https://www.google.com/maps/place/?q=place_id:${placeId}`,
    source: "apify",
    runId: ctx.runId,
    datasetId: ctx.datasetId,
    fetchedAt,
    extra,
  });
  return { rec, hours };
}

/** Which item keys carry hours or open/closed state, with one sample value each (business data only). */
function hoursKeys(items: Item[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const it of items)
    for (const [k, v] of Object.entries(it))
      if (/hour|open|closed|timezone/i.test(k) && !(k in out) && v !== null && v !== undefined && v !== "") out[k] = JSON.stringify(v).slice(0, 220);
  return out;
}

function hoursReport(items: Item[], fallbackFetchedAt: Date) {
  const now = new Date();
  const rows = items.map((it) => {
    const h = hoursFromItem(it, HOSPITAL.tz);
    const ll = latLng(it);
    const scraped = str(it.scrapedAt);
    const at = scraped && !Number.isNaN(Date.parse(scraped)) ? new Date(scraped) : fallbackFetchedAt;
    const closedFlag = it.permanentlyClosed === true || it.temporarilyClosed === true;
    const ours = closedFlag ? false : openAt(h, at);
    const google = googleOpen(str(it.openingHoursState));
    const services = serviceHoursFromItem(it, HOSPITAL.tz);
    const counter = pharmacyService(services);
    return {
      services: Object.fromEntries(Object.entries(services).map(([k, v]) => [k, describeHours(v)])),
      pharmacyCounter: counter ? describeHours(counter[1]) : null,
      pharmacyCounterOpenNow: counter && !closedFlag ? openAt(counter[1], now) : null,
      pharmacyCounterOpenSun0207: counter && !closedFlag ? openAtLocal(counter[1], 0, 2 * 60 + 7) : null,
      name: str(it.title) ?? str(it.name) ?? "?",
      category: categoryOf(it),
      pharmacy: isPharmacy(it),
      distanceM: ll ? distanceM(HOSPITAL.lat, HOSPITAL.lng, ll[0], ll[1]) : null,
      shape: h.shape,
      tz: `${h.tz} (${h.tzSource})`,
      daysKnown: h.daysKnown.length,
      unparsed: h.unparsed,
      alwaysOpen: h.alwaysOpen,
      summary: describeHours(h),
      stateAtFetch: str(it.openingHoursState) ?? null,
      fetchedAt: at.toISOString(),
      openAtFetchComputed: ours,
      openAtFetchGoogle: google,
      agree: ours === null || google === null ? null : ours === google,
      openNowComputed: closedFlag ? false : openAt(h, now),
      openSun0207Computed: closedFlag ? false : openAtLocal(h, 0, 2 * 60 + 7),
    };
  });
  const withHours = rows.filter((r) => r.daysKnown > 0 || r.unparsed.length > 0).length;
  const summary = {
    items: rows.length,
    pharmacies: rows.filter((r) => r.pharmacy).length,
    withHours,
    fullyParsed: rows.filter((r) => r.daysKnown === 7 && r.unparsed.length === 0).length,
    alwaysOpen: rows.filter((r) => r.alwaysOpen).length,
    withServiceHours: rows.filter((r) => Object.keys(r.services).length > 0).length,
    withPharmacyCounterHours: rows.filter((r) => r.pharmacyCounter).length,
    storeOpen24ButCounterNot: rows.filter((r) => r.alwaysOpen && r.pharmacyCounter && r.pharmacyCounter !== "Open 24 hours, 7 days a week").length,
    googleStatePresent: rows.filter((r) => r.stateAtFetch).length,
    agreeWithGoogle: rows.filter((r) => r.agree === true).length,
    disagreeWithGoogle: rows.filter((r) => r.agree === false).length,
    tzFromActor: rows.filter((r) => r.tz.endsWith("(actor)")).length,
    shapes: uniq(rows.map((r) => r.shape)),
    distinctHourStrings: uniq(items.flatMap((it) => hoursFromItem(it, HOSPITAL.tz).raw)).slice(0, 40),
    hoursKeys: hoursKeys(items),
    evaluatedAt: now.toISOString(),
  };
  return { summary, rows };
}

function printHours(rep: ReturnType<typeof hoursReport>) {
  console.log(`\n  hours: ${JSON.stringify({ ...rep.summary, distinctHourStrings: undefined, hoursKeys: undefined })}`);
  console.log(`  hour strings seen: ${JSON.stringify(rep.summary.distinctHourStrings)}`);
  console.log(`  hours-related keys: ${JSON.stringify(rep.summary.hoursKeys)}`);
  for (const r of rep.rows)
    console.log(
      `    ${r.name.slice(0, 44).padEnd(44)} ${String(r.distanceM ?? "?").padStart(5)} m · ${r.category} · ${r.summary} · ` +
        `fetch: ours ${r.openAtFetchComputed} / Google "${r.stateAtFetch ?? "-"}" · now ${r.openNowComputed} · Sun 02:07 ${r.openSun0207Computed}` +
        `${r.pharmacyCounter ? ` · PHARMACY COUNTER ${r.pharmacyCounter} (now ${r.pharmacyCounterOpenNow}, Sun 02:07 ${r.pharmacyCounterOpenSun0207})` : ""}` +
        `${r.unparsed.length ? ` · UNPARSED ${JSON.stringify(r.unparsed)}` : ""}`,
    );
}

async function phaseApify(): Promise<void> {
  const store = load<{ chosen: Card | null }>("store.json");
  if (!store?.chosen) throw new Error("no chosen Actor: run the store phase first");
  const chosen = store.chosen;
  const recipe = RECIPES[chosen.fullName];
  if (!recipe) throw new Error(`no input recipe for ${chosen.fullName}`);
  if (!chosen.feasible) throw new Error(`${chosen.fullName} is not feasible: ${chosen.reasons.join("; ")}`);
  const caps: apify.RunCaps = { maxTotalChargeUsd: RUN_CAP_USD, timeoutSecs: RUN_TIMEOUT_SECS, memoryMbytes: recipe.memoryMbytes, maxItems: RESULT_LIMIT };
  const input = recipe.input(LIVE_QUERY, RESULT_LIMIT, GEO ? { lat: HOSPITAL.lat, lng: HOSPITAL.lng, radiusKm: GEO_RADIUS_KM } : null);

  console.log(`\nApify: ONE capped run of ${chosen.fullName} for "${LIVE_QUERY}"`);
  let guard = load<RunGuard>(`apify-run${SUFFIX}.json`);
  if (guard) {
    console.log(`  · reusing run ${guard.runId}; no new paid run (delete ${join(OUT, `apify-run${SUFFIX}.json`)} only if another run is approved)`);
  } else {
    console.log(`  caps ${JSON.stringify(caps)}; input ${JSON.stringify(input)}`);
    const t0 = Date.now();
    const started = await apify.startRun(chosen.fullName, input, caps, { actor: ACTOR });
    guard = { runId: started.id, actorId: chosen.fullName, input, caps, startRequestedAt: new Date(t0).toISOString(), startAckMs: Date.now() - t0, t0 };
    save(`apify-run${SUFFIX}.json`, guard);
    console.log(`  ✓ started run ${started.id} (${started.status}) in ${guard.startAckMs} ms`);
  }

  // A reused run is re-read with getRun(), which books no cost: waitForRun()/settleRunCost() book per process, so
  // calling them again in a new process would put the run's cost on the ledger twice.
  const reused = guard.wallMs !== undefined;
  let run: apify.ApifyRun;
  let failure: string | null = null;
  if (reused) {
    run = await apify.getRun(guard.runId, { actor: ACTOR });
    if (run.status !== "SUCCEEDED") failure = `run ${run.id} ended ${run.status}`;
  } else {
    try {
      run = await apify.waitForRun(guard.runId, { timeoutMs: (RUN_TIMEOUT_SECS + 90) * 1000, actor: ACTOR });
    } catch (err) {
      if (!(err instanceof apify.ApifyRunError)) throw err;
      run = err.run;
      failure = err.message;
      console.log(`  ✗ ${failure}`);
    }
  }
  const items = run.defaultDatasetId ? await apify.datasetItems<Item>(run.defaultDatasetId, { limit: RESULT_LIMIT, actor: ACTOR }) : [];
  const wallMs = guard.wallMs ?? Date.now() - guard.t0;
  save(`apify-items${SUFFIX}.json`, items);
  console.log(`  ✓ run ${run.id} ${run.status}: ${run.runTimeSecs.toFixed(1)} s on Apify, ${(wallMs / 1000).toFixed(1)} s from start request to items, ${items.length} item(s), dataset ${run.defaultDatasetId}`);

  // Cost: Apify revises usage after the end (docs/facts/world.md); read it again after 15 s, then audit
  // the pay-per-event charges from chargedEventCounts × the run's own pricingInfo.
  let settle = guard.settle;
  if (!settle) {
    await sleep(15_000);
    settle = await apify.settleRunCost(run.id, { actor: ACTOR });
    guard = { ...guard, wallMs, settle };
    save(`apify-run${SUFFIX}.json`, guard);
  }
  const raw = await call<{ data: RawRunFull }>("apify", `/v2/actor-runs/${run.id}`, { actor: ACTOR, label: `run ${run.id} details (cost audit)` });
  const rd = raw.data.data;
  const events = rd.pricingInfo?.pricingPerEvent?.actorChargeEvents ?? {};
  const charges = Object.entries(rd.chargedEventCounts ?? {}).map(([event, count]) => {
    const e = events[event];
    const price = e?.eventTieredPricingUsd?.[APIFY_TIER]?.tieredEventPriceUsd ?? e?.eventPriceUsd ?? null;
    return { event, count, priceUsd: price, usd: price === null ? null : Number((price * count).toFixed(6)) };
  });
  const eventUsd = charges.reduce((s, c) => s + (c.usd ?? 0), 0);
  const cost = {
    usageTotalUsd: rd.usageTotalUsd ?? null,
    usageUsd: rd.usageUsd ?? null,
    chargedEventCounts: rd.chargedEventCounts ?? null,
    charges,
    eventChargesUsd: Number(eventUsd.toFixed(6)),
    settle,
    optionsEcho: rd.options ?? null,
    pricingModelAtRun: rd.pricingInfo?.pricingModel ?? null,
  };
  console.log(`  cost: usageTotalUsd ${usd(cost.usageTotalUsd)}; PPE events ${JSON.stringify(charges)} = ${usd(cost.eventChargesUsd)} (${APIFY_TIER} tier); options ${JSON.stringify(rd.options)}`);

  // City records → both indexes (namespace spike-live).
  const fetchedAt = run.finishedAt ? new Date(run.finishedAt) : new Date();
  const mapped = items.map((it) => liveRecord(it, { runId: run.id, datasetId: run.defaultDatasetId, actorId: chosen.fullName, fetchedAt })).filter((x): x is NonNullable<typeof x> => x !== null);
  const records = mapped.map((m) => m.rec);
  const upsert: Record<string, unknown> = {};
  for (const index of [DENSE, SPARSE]) {
    const [r, ms] = await timed(() => pine.upsertRecords(index, NS_LIVE, records, { actor: ACTOR }));
    const t0 = performance.now();
    let found = 0;
    for (let i = 0; i < 60 && found < records.length; i++) {
      found = (await pine.fetchRecords(index, NS_LIVE, records.map((x) => x._id), { actor: ACTOR })).records.size;
      if (found < records.length) await sleep(500);
    }
    upsert[index] = { records: r.upserted, upsertMs: Math.round(ms), fetchableAfterMs: Math.round(performance.now() - t0), found };
  }
  console.log(`  ✓ ${records.length}/${items.length} items mapped to city records and upserted: ${JSON.stringify(upsert)}`);
  if (records[0]) console.log(`  sample record: ${JSON.stringify({ ...records[0], text: String(records[0].text).slice(0, 160) })}`);

  const rep = hoursReport(items, fetchedAt);
  printHours(rep);
  const out = {
    at: new Date().toISOString(),
    actorId: chosen.fullName,
    recipeNotes: recipe.notes,
    query: LIVE_QUERY,
    caps,
    input,
    run: { id: run.id, status: run.status, failure, startedAt: run.startedAt, finishedAt: run.finishedAt, runTimeSecs: run.runTimeSecs, computeUnits: run.computeUnits, datasetId: run.defaultDatasetId, startAckMs: guard.startAckMs, wallMs, items: items.length },
    cost,
    itemKeys: uniq(items.flatMap((it) => Object.keys(it))).sort(),
    mapped: records.length,
    upsert,
    hours: rep,
  };
  save(`apify${SUFFIX}.json`, out);
  console.log(`\nSPIKE_JSON apify ${JSON.stringify({ run: out.run, cost: { usageTotalUsd: cost.usageTotalUsd, eventChargesUsd: cost.eventChargesUsd, settledUsd: settle.finalUsd }, mapped: records.length, hours: rep.summary.fullyParsed })}`);
  await phaseMemory();
}

async function phaseHours(): Promise<void> {
  const items = load<Item[]>(`apify-items${SUFFIX}.json`);
  const out = load<{ run: { finishedAt: string | null } }>(`apify${SUFFIX}.json`);
  if (!items) throw new Error("no saved items: run the apify phase first");
  const rep = hoursReport(items, out?.run.finishedAt ? new Date(out.run.finishedAt) : new Date());
  printHours(rep);
  save(`hours${SUFFIX}.json`, rep);
}

async function phaseMemory(): Promise<void> {
  const live = load<{ run: { id: string; wallMs: number; runTimeSecs: number } }>(`apify${SUFFIX}.json`);
  const q = "24 hour pharmacy near Northwestern Memorial Hospital";
  const fields = ["name", "address", "hours_struct", "open_24_7", "pharmacy_hours_struct", "pharmacy_open_24_7", "run_id", "fetched_at", "valid_to", "distance_m", "source_url"];
  const filter = { kind: { $eq: "pharmacy" } };
  const lat: number[] = [];
  let card: Record<string, unknown> | null = null;
  console.log(`\nMemory: "${q}" from ${NS_LIVE} (dense+sparse in parallel, RRF, open-now computed in code; no rerank), ${MEMORY_SAMPLES} calls`);
  for (let i = 0; i < MEMORY_SAMPLES; i++) {
    const t0 = performance.now();
    const [d, s] = await Promise.all([
      pine.search(DENSE, NS_LIVE, { text: q, topK: TOP_K, filter, fields }, { actor: ACTOR }),
      pine.search(SPARSE, NS_LIVE, { text: q, topK: TOP_K, filter, fields }, { actor: ACTOR }),
    ]);
    const byId = new Map([...d.hits, ...s.hits].map((h) => [h.id, h.fields]));
    const now = new Date();
    const answers = rrf([d.hits, s.hits]).map((r) => {
      const f = byId.get(r.id) ?? {};
      // For a prescription, the pharmacy counter's hours decide; the store's hours are the fallback.
      const counter = typeof f.pharmacy_hours_struct === "string" ? hoursFromJson(f.pharmacy_hours_struct) : null;
      const h = counter ?? (typeof f.hours_struct === "string" ? hoursFromJson(f.hours_struct) : null);
      const open24 = counter ? f.pharmacy_open_24_7 === true : f.open_24_7 === true;
      return { id: r.id, f, open: h ? openAt(h, now) : null, h, open24, hoursOf: counter ? "pharmacy counter" : "store" };
    });
    const best = answers.find((a) => a.open === true && a.open24) ?? answers.find((a) => a.open === true) ?? answers[0];
    lat.push(performance.now() - t0);
    if (best)
      card = {
        name: best.f.name,
        address: best.f.address,
        openNowComputed: best.open,
        open24_7: best.open24,
        hoursOf: best.hoursOf,
        hours: best.h ? describeHours(best.h) : null,
        distanceM: best.f.distance_m,
        source: `Apify run ${String(best.f.run_id)}`,
        fetchedAt: best.f.fetched_at,
        validTo: best.f.valid_to,
        sourceUrl: best.f.source_url,
        candidates: answers.length,
        openNowCount: answers.filter((a) => a.open === true).length,
      };
  }
  const st = stats(lat);
  console.log(`  latency ${JSON.stringify(st)} ms; live run took ${live ? `${(live.run.wallMs / 1000).toFixed(1)} s wall (${live.run.runTimeSecs.toFixed(1)} s on Apify)` : "?"}`);
  console.log(`  card: ${JSON.stringify(card)}`);
  save(`memory${SUFFIX}.json`, { at: new Date().toISOString(), query: q, latencyMs: st, card, liveWallMs: live?.run.wallMs ?? null });
  console.log(`\nSPIKE_JSON memory ${JSON.stringify({ latencyMs: st, card })}`);
}

/** Offline checks of the parsing and fusion code (no network). */
async function phaseSelftest(): Promise<void> {
  let failed = 0;
  const eq = (what: string, got: unknown, want: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) failed++;
    console.log(`  ${ok ? "✓" : "✗"} ${what}${ok ? "" : `: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
  };
  console.log("\nselftest");
  eq("Open 24 hours", parseDayHours("Open 24 hours"), [[0, 1440]]);
  eq("Closed", parseDayHours("Closed"), []);
  eq("7 AM–10 PM", parseDayHours("7 AM–10 PM"), [[420, 1320]]);
  eq("narrow no-break spaces", parseDayHours("7 AM – 10 PM"), [[420, 1320]]);
  eq("11:30 AM–12 AM closes at midnight", parseDayHours("11:30 AM–12 AM"), [[690, 1440]]);
  eq("split shift, first meridiem implied", parseDayHours("11 AM–2:30 PM, 5–10 PM"), [[660, 870], [1020, 1320]]);
  eq("compass 'to'", parseDayHours("8 AM to 10 PM"), [[480, 1320]]);
  eq("past midnight", parseDayHours("10 PM–2 AM"), [[1320, 1560]]);
  eq("note in parentheses", parseDayHours("9 AM–5 PM (Hours might differ)"), [[540, 1020]]);
  eq("unknown format → null", parseDayHours("by appointment"), null);
  const fri = { periods: [{ d: 5, open: 1320, close: 1560 }], daysKnown: [5, 6] };
  eq("Fri 10 PM–2 AM is open Sat 01:00", openAtLocal(fri, 6, 60), true);
  eq("… and closed Sat 03:00", openAtLocal(fri, 6, 180), false);
  eq("unknown day → null", openAtLocal(fri, 2, 600), null);
  eq("2026-11-29T08:07Z is Sun 02:07 in Chicago", localClock(new Date("2026-11-29T08:07:00Z"), "America/Chicago"), { d: 0, m: 127 });
  const item = { timezone: "America/Chicago", openingHoursDetailed: DAY_NAMES.map((d) => ({ day: d.charAt(0).toUpperCase() + d.slice(1), hours: ["Open 24 hours"] })), serviceHours: { Pharmacy: { Monday: "8 AM–10 PM", Sunday: "10 AM–6 PM" } } };
  const h = hoursFromItem(item, "UTC");
  eq("24/7 store parsed from openingHoursDetailed", [h.alwaysOpen, h.tz, h.tzSource, h.daysKnown.length], [true, "America/Chicago", "actor", 7]);
  const counter = pharmacyService(serviceHoursFromItem(item, "UTC"));
  eq("pharmacy counter found in serviceHours", counter?.[0], "Pharmacy");
  eq("counter closed Sun 02:07 although the store is open", [openAtLocal(h, 0, 127), counter ? openAtLocal(counter[1], 0, 127) : "missing"], [true, false]);
  eq("counter hours only partly known → null on Tue", counter ? openAtLocal(counter[1], 2, 600) : "missing", null);
  eq("compass shape [{day, hours}]", hoursFromItem({ openingHours: [{ day: "Monday", hours: "7 AM to 10 PM" }] }, HOSPITAL.tz).periods, [{ d: 1, open: 420, close: 1320 }]);
  // The hours fields of the example item in scraperlink/google-maps-scraper's README (default build, 2026-11-29).
  const readme = {
    timezone: "America/Toronto",
    openingHours: { Friday: "11:30 AM–12 AM", Saturday: "10:30 AM–12 AM", Sunday: "10:30 AM–12 AM", Monday: "11:30 AM–12 AM", Tuesday: "11:30 AM–12 AM", Wednesday: "11:30 AM–12 AM", Thursday: "11:30 AM–12 AM" },
    openingHoursState: "Open · Closes 12 AM",
    serviceHours: { Lunch: { Friday: "11:30 AM–2 PM" }, "Happy hours": { Friday: "2:30–5:30 PM" }, Kitchen: { Friday: "11:30 AM–12 AM" }, Dinner: { Friday: "3 PM–12 AM" }, Brunch: { Friday: "Closed" } },
  };
  const rh = hoursFromItem(readme, "UTC");
  eq("README example: 7 days parsed, tz from the Actor", [rh.daysKnown.length, rh.unparsed.length, rh.tz], [7, 0, "America/Toronto"]);
  eq("README example: Fri 23:59 open, Sat 00:30 closed (closes at midnight)", [openAtLocal(rh, 5, 1439), openAtLocal(rh, 6, 30)], [true, false]);
  const rs = serviceHoursFromItem(readme, "UTC");
  eq("README example: 'Happy hours' 2:30–5:30 PM takes PM from the end", rs["Happy hours"]?.periods, [{ d: 5, open: 870, close: 1050 }]);
  eq("README example: service hours for Friday only → unknown on Saturday", rs.Dinner ? openAtLocal(rs.Dinner, 6, 1200) : "missing", null);
  eq("Google state strings", ["Open · Closes 10 PM", "Closed · Opens 9 AM", "Open 24 hours", "Closes soon · 10 PM", "Opens soon · 9 AM"].map(googleOpen), [true, false, true, true, false]);
  eq("describeHours", describeHours(weekHours({ wk: [9, 18], we: null })), "Mon–Fri 9 AM–6 PM; Sat–Sun closed");
  eq("geohash reference (57.64911, 10.40744)", geohash(57.64911, 10.40744, 11), "u4pruydqqvj");
  eq("RRF: tie broken by dense rank", rrf([[{ id: "a" }, { id: "b" }, { id: "c" }], [{ id: "b" }, { id: "a" }, { id: "d" }]]).map((r) => r.id), ["a", "b", "c", "d"]);
  eq("RRF: k=60 score of a doc ranked 1st in both", r3(rrf([[{ id: "x" }], [{ id: "x" }]])[0]?.score ?? 0), r3(2 / 61));
  if (failed > 0) process.exitCode = 1;
  console.log(`  ${failed === 0 ? "all passed" : `${failed} failed`}`);
}

// =============================================================================================
// Main
// =============================================================================================
function ledgerSummary(firstRow: number) {
  const rows = ledger().recent(20_000).filter((r) => r.id > firstRow && r.kind === "call");
  const by = new Map<string, { calls: number; costUsd: number }>();
  for (const r of rows) {
    const x = by.get(r.provider) ?? { calls: 0, costUsd: 0 };
    x.calls++;
    x.costUsd += r.costUsd;
    by.set(r.provider, x);
  }
  console.log(`\nLedger (this invocation): ${[...by].map(([p, x]) => `${p} ${x.calls} calls ${usd(x.costUsd)}`).join(" · ") || "no calls"} · chain ${JSON.stringify(ledger().verifyChain())}`);
}

const PHASES: Record<string, () => Promise<void>> = { selftest: phaseSelftest, store: phaseStore, pinecone: phasePinecone, stress: phaseStress, apify: phaseApify, hours: phaseHours, memory: phaseMemory };
const phase = process.argv[2] ?? "help";
mkdirSync(OUT, { recursive: true });
const firstRow = ledger().recent(1)[0]?.id ?? 0;
if (phase === "all") {
  for (const p of ["store", "pinecone", "stress", "apify"]) await PHASES[p]?.();
} else if (PHASES[phase]) {
  await PHASES[phase]?.();
} else {
  console.log("usage: bun run scripts/spike-city.ts <selftest|store|pinecone|stress|apify|hours|memory|all>");
  process.exit(2);
}
ledgerSummary(firstRow);
