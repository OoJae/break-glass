/**
 * Maps Actor output → city records (docs/facts/spike-city.md §3). Every item is validated in code before it can become
 * memory: the category matches the need, it is within MAX_DISTANCE_M of the family's place, its hours parse, it is not
 * flagged closed, and it has a rating or reviews. Hours are parsed per day into minute spans; a day that does not parse
 * is unknown, never guessed. A store's pharmacy counter hours (serviceHours) are kept beside the store's.
 */
import { createHash } from "node:crypto";
import type { MetadataValue, PineconeRecord } from "../partners/pinecone.ts";
import type { Place } from "../shared/contracts.ts";

/** A record further than this from the family's place is not an answer (the spike's run returned one 2.2 km away). */
export const MAX_DISTANCE_M = 2_000;
/** The most characters LogisticsAnswer.source_url holds (contracts: S.text("https", 300)). */
export const MAX_SOURCE_URL = 300;

type Item = Record<string, unknown>;
export interface WeekHours {
  tz: string;
  daysKnown: number[];
  periods: Array<[number, number, number]>;
}

/** Record kinds a places run can fill, and the Maps categories that count as that kind. */
export const PLACE_KINDS = {
  // "24 hour pharmacy" with coordinates returned 0 items (MEASURED 10:20 UTC); open-now is computed in code anyway.
  pharmacy: { query: "pharmacy", category: /pharmac|drug ?store|chemist/i },
  parking: { query: "parking garage", category: /parking/i },
  hotel: { query: "hotel", category: /hotel|inn|lodging|suites/i },
  urgent_care: { query: "urgent care", category: /urgent care|walk-in clinic|medical clinic/i },
  pet_boarding: { query: "pet boarding", category: /pet (boarding|hotel|sitter)|kennel|dog (boarding|day care)/i },
  grocery: { query: "grocery store", category: /grocery|supermarket|food market/i },
  gas_station: { query: "gas station", category: /gas station|fuel/i },
  laundromat: { query: "laundromat", category: /laundromat|laundry/i },
} as const;
export type PlaceKind = keyof typeof PLACE_KINDS;

/** Validity of a record (design choices, not measurements: spike-city.md §1). */
export const VALID_DAYS = 30;
const HALF_LIFE_DAYS: Readonly<Record<PlaceKind, number>> = { pharmacy: 90, parking: 30, hotel: 30, urgent_care: 60, pet_boarding: 90, grocery: 60, gas_station: 60, laundromat: 90 };
const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

/** One day's hours text → minute spans; [] = closed; null = not understood (that day stays unknown). */
export function parseDayHours(raw: string): Array<[number, number]> | null {
  const s = raw
    .replace(/[   ‎‏]/g, " ")
    .replace(/[‒-―]/g, "–")
    .replace(/\(.*?\)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!s) return null;
  if (/^(open )?24 hours$|^open 24\/7$|^24\/7$/.test(s)) return [[0, 1440]];
  if (s === "closed") return [];
  const out: Array<[number, number]> = [];
  for (const part of s.split(/\s*[,;]\s*/)) {
    const m = /^(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?\s*(?:–|-|to)\s*(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?$/.exec(part);
    if (!m) return null;
    const mer = (x: string | undefined): "am" | "pm" | null => (x ? (x.startsWith("p") ? "pm" : "am") : null);
    const endMer = mer(m[6]);
    const open = minutes(Number(m[1]), Number(m[2] ?? 0), mer(m[3]) ?? endMer);
    let close = minutes(Number(m[4]), Number(m[5] ?? 0), endMer);
    if (open >= 1440 || close > 1440) return null;
    if (close <= open) close += 1440;
    out.push([open, close]);
  }
  return out;
}

function minutes(h: number, m: number, mer: "am" | "pm" | null): number {
  return mer === null ? h * 60 + m : ((h % 12) + (mer === "pm" ? 12 : 0)) * 60 + m;
}

/** `[{day, hours}]` or `{Day: hours}` (hours a string or string[]) → the week, in the Actor's time zone. */
export function weekHours(src: unknown, tz: string): WeekHours | null {
  const days = new Map<number, string[]>();
  const put = (day: unknown, hours: unknown) => {
    const d = typeof day === "string" ? DAY_NAMES.findIndex((n) => day.trim().toLowerCase().startsWith(n.slice(0, 3))) : -1;
    if (d >= 0) days.set(d, [...(days.get(d) ?? []), ...strings(hours)]);
  };
  if (Array.isArray(src)) for (const e of src) put((e as Item)?.day, (e as Item)?.hours);
  else if (src && typeof src === "object") for (const [k, v] of Object.entries(src as Item)) put(k, v);
  if (days.size === 0) return null;
  const week: WeekHours = { tz, daysKnown: [], periods: [] };
  for (const [d, list] of [...days].sort((a, b) => a[0] - b[0])) {
    const spans = list.map(parseDayHours);
    if (list.length === 0 || spans.some((s) => s === null)) continue;
    week.daysKnown.push(d);
    for (const s of spans) for (const [open, close] of s!) week.periods.push([d, open, close]);
  }
  return week;
}

export function hoursStruct(h: WeekHours): string {
  return JSON.stringify({ v: 1, tz: h.tz, days_known: h.daysKnown, periods: h.periods });
}

export interface RunMeta {
  runId: string;
  datasetId: string;
  actorId: string;
  query: string;
  fetchedAt: Date;
  /** The family's time zone (DeskConfig.tz), for items that carry none of their own. */
  tz: string;
}
export type Verdict = { ok: true; record: PineconeRecord } | { ok: false; reason: string };

/** One Maps item → a validated city record of `kind`, or the reason it was refused. */
export function placeRecord(it: Item, kind: PlaceKind, place: Place, meta: RunMeta): Verdict {
  const name = str(it.title) ?? str(it.name);
  const loc = (it.location ?? {}) as Item;
  const lat = num(loc.lat) ?? num(it.latitude);
  const lng = num(loc.lng) ?? num(it.longitude);
  const category = str(it.categoryName) ?? strings(it.categories)[0] ?? "";
  const url = sourceUrlOf(it);
  if (!name || lat === undefined || lng === undefined || !url) return { ok: false, reason: "no name, coordinates or https url" };
  if (!PLACE_KINDS[kind].category.test([category, ...strings(it.categories)].join(" "))) return { ok: false, reason: `category "${category.slice(0, 40)}" is not ${kind}` };
  if (place.lat === null || place.lon === null) return { ok: false, reason: "the family's place has no coordinates" };
  const distance = Math.round(haversineM(place.lat, place.lon, lat, lng));
  if (distance > MAX_DISTANCE_M) return { ok: false, reason: `${distance} m away` };
  if (it.permanentlyClosed === true || it.temporarilyClosed === true) return { ok: false, reason: "flagged closed" };
  const rating = num(it.totalScore) ?? num(it.rating);
  const reviews = num(it.reviewsCount) ?? 0;
  if (rating === undefined && reviews === 0) return { ok: false, reason: "no rating or reviews" };
  const tz = str(it.timezone) ?? str(it.timeZone) ?? meta.tz;
  const hours = weekHours(Array.isArray(it.openingHoursDetailed) && it.openingHoursDetailed.length ? it.openingHoursDetailed : it.openingHours, tz);
  if (!hours || hours.daysKnown.length === 0) return { ok: false, reason: "no hours that parse" };
  const counterSrc = Object.entries((it.serviceHours ?? {}) as Item).find(([svc]) => /pharmac/i.test(svc))?.[1];
  const counter = kind === "pharmacy" && counterSrc ? weekHours(counterSrc, tz) : null;
  const address = str(it.address) ?? "";
  const placeId = str(it.placeId) ?? createHash("sha256").update(`${name}|${address}`).digest("hex").slice(0, 24);
  const fetchedAt = str(it.scrapedAt) && Number.isFinite(Date.parse(str(it.scrapedAt)!)) ? new Date(str(it.scrapedAt)!) : meta.fetchedAt;
  const validTo = new Date(fetchedAt.getTime() + VALID_DAYS * 86_400_000);
  const extra: Record<string, MetadataValue> = {};
  if (counter && counter.daysKnown.length) extra.pharmacy_hours_struct = hoursStruct(counter);
  if (rating !== undefined) extra.rating = rating;
  return {
    ok: true,
    record: {
      _id: `gm-${placeId}`.slice(0, 120),
      text: `${name}. ${category} at ${address}. ${describeWeek(hours)}.`,
      name,
      kind,
      category,
      address,
      lat,
      lng,
      distance_m: distance,
      hours_struct: hoursStruct(hours),
      tz,
      reviews,
      source: "apify",
      synthetic: false,
      source_url: url,
      run_id: meta.runId,
      dataset_id: meta.datasetId,
      actor_id: meta.actorId,
      query: meta.query,
      place_id: placeId,
      fetched_at: fetchedAt.toISOString(),
      fetched_at_ts: Math.floor(fetchedAt.getTime() / 1000),
      valid_to: validTo.toISOString(),
      valid_to_ts: Math.floor(validTo.getTime() / 1000),
      half_life_days: HALF_LIFE_DAYS[kind],
      ...extra,
    },
  };
}

/** "Open 24 hours" when every day is all day; otherwise how many days are known. Used only in the embedded text. */
export function describeWeek(h: WeekHours): string {
  const allDay = h.daysKnown.length === 7 && h.daysKnown.every((d) => h.periods.some(([pd, open, close]) => pd === d && open === 0 && close >= 1440));
  return allDay ? "Open 24 hours, 7 days" : `Hours known for ${h.daysKnown.length} of 7 days`;
}

export function haversineM(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const s = Math.sin(rad(bLat - aLat) / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(rad(bLng - aLng) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(s));
}

/**
 * The item's https source, short enough for an answer. A longer one (a search URL that spells out the place's name,
 * as compass/google-maps-extractor builds) becomes Google's place-id link; with no place id, the item has no source.
 */
function sourceUrlOf(it: Item): string | null {
  const urls = [str(it.googleMapsUrl), str(it.url)].filter((u): u is string => u?.startsWith("https://") === true);
  const short = urls.find((u) => u.length <= MAX_SOURCE_URL);
  if (short || urls.length === 0) return short ?? null;
  const placeId = str(it.placeId);
  return placeId && /^[A-Za-z0-9_-]{1,200}$/.test(placeId) ? `https://www.google.com/maps/place/?q=place_id:${placeId}` : null;
}

function str(x: unknown): string | undefined {
  return typeof x === "string" && x.trim() ? x.trim() : undefined;
}
function num(x: unknown): number | undefined {
  return typeof x === "number" && Number.isFinite(x) ? x : undefined;
}
function strings(x: unknown): string[] {
  return Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : typeof x === "string" ? [x] : [];
}
