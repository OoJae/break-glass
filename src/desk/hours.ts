/**
 * Opening hours as stored on a city record (`hours_struct`, a JSON string because Pinecone metadata is flat) and "open
 * now" computed in code at query time, in the place's own time zone (docs/facts/spike-city.md §3: the computed state
 * matched Google's for 3/3 live places with hours). A day whose hours are missing or unparsed is unknown (null), never a
 * guess. Google's open/closed state at fetch time is a snapshot and is never reused as "open now".
 *
 * hours_struct: {"v":1,"tz":"America/Chicago","days_known":[0..6],"periods":[[day,openMin,closeMin],…]} (an
 * "always_open" key from the spike's records is ignored: periods already say it).
 * Day 0 is Sunday; minutes count from local midnight; a close above 1440 runs past midnight into the next day.
 */
export interface Period {
  d: number;
  open: number;
  close: number;
}
export interface Hours {
  tz: string;
  /** Days whose hours are fully known (a closed day counts as known). */
  daysKnown: number[];
  periods: Period[];
}

const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const isDay = (x: unknown): x is number => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 6;
const isMinute = (x: unknown, max: number): x is number => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= max;

/** Parse a stored hours_struct; null if it is not one (so the answer reads "unknown"). */
export function hoursFromStruct(json: string): Hours | null {
  let o: { v?: unknown; tz?: unknown; days_known?: unknown; periods?: unknown };
  try {
    o = JSON.parse(json) as typeof o;
  } catch {
    return null;
  }
  if (o?.v !== 1 || typeof o.tz !== "string" || !validTz(o.tz) || !Array.isArray(o.days_known) || !Array.isArray(o.periods)) return null;
  if (!o.days_known.every(isDay)) return null;
  const periods: Period[] = [];
  for (const p of o.periods) {
    if (!Array.isArray(p) || p.length !== 3 || !isDay(p[0]) || !isMinute(p[1], 1439) || !isMinute(p[2], 2880) || p[2] <= p[1]) return null;
    periods.push({ d: p[0], open: p[1], close: p[2] });
  }
  return { tz: o.tz, daysKnown: o.days_known, periods };
}

/** Local weekday (0 = Sunday) and minute of the day at `at` in `tz`. */
export function localClock(at: Date, tz: string): { d: number; m: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { d: (DAY_SHORT as readonly string[]).indexOf(get("weekday")), m: Number(get("hour")) * 60 + Number(get("minute")) };
}

/**
 * Open at local (day, minute)? Spans from the previous day that run past midnight count. null when the answer depends on
 * a day whose hours are unknown: today, or yesterday (a span from it may still cover this minute).
 */
export function openAtLocal(h: Pick<Hours, "periods" | "daysKnown">, d: number, m: number): boolean | null {
  const prev = (d + 6) % 7;
  if (h.periods.some((p) => p.d === prev && p.close > 1440 && m < p.close - 1440)) return true;
  if (h.periods.some((p) => p.d === d && m >= p.open && m < p.close)) return true;
  return h.daysKnown.includes(d) && h.daysKnown.includes(prev) ? false : null;
}

export function openAt(h: Hours, at: Date): boolean | null {
  const { d, m } = localClock(at, h.tz);
  return openAtLocal(h, d, m);
}

/**
 * Today's hours in the place's time zone: "Open 24 hours", "until 2 AM, 9 AM–5 PM" (yesterday's span running past
 * midnight comes first), "Closed", or null when unknown. A day with no spans of its own reads "Closed" only when
 * yesterday is known too, so the text never contradicts open_now.
 */
export function hoursToday(h: Hours, at: Date): string | null {
  const { d } = localClock(at, h.tz);
  const prev = (d + 6) % 7;
  if (!h.daysKnown.includes(d)) return null;
  const today = h.periods.filter((p) => p.d === d);
  if (today.some((p) => p.open === 0 && p.close >= 1440)) return "Open 24 hours";
  const carry = h.periods.filter((p) => p.d === prev && p.close > 1440).map((p) => `until ${clock(p.close - 1440)}`);
  const spans = [...carry, ...today.map((p) => `${clock(p.open)}–${clock(p.close)}`)];
  if (spans.length) return spans.join(", ");
  return h.daysKnown.includes(prev) ? "Closed" : null;
}

function clock(min: number): string {
  if (min > 0 && min % 1440 === 0) return "12 AM";
  const h24 = Math.floor(min / 60) % 24;
  const mm = min % 60;
  return `${h24 % 12 === 0 ? 12 : h24 % 12}${mm ? `:${String(mm).padStart(2, "0")}` : ""} ${h24 < 12 ? "AM" : "PM"}`;
}

function validTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
