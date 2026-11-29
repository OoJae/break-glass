/**
 * A live answer (LogisticsQuery.live_ok): when city memory has no answer, the sommelier picks the Actor (feasibility
 * gate, one fallback), one capped run searches around the family's place by coordinates, every item is validated in
 * code, and the best record becomes the answer (source "live", with the sommelier card). The validated records are
 * kept in city memory, so the next ask is answered from memory in about half a second instead of about ten.
 *
 * At most one live answer per LIVE_MIN_INTERVAL_MS per desk (the door enforces the same limit globally, §3.7); the
 * runner books the slot and records every run. The cost on the answer is what Apify had booked when the run ended; the
 * runner settles it ≥ 15 s later. A record that cannot be kept in memory still answers tonight.
 */
import type { PineconeRecord } from "../partners/pinecone.ts";
import type { LogisticsAnswer, LogisticsQuery, NeedKind, Place } from "../shared/contracts.ts";
import { CITY_INDEX, answerFromRecords } from "./city.ts";
import { PLACE_KINDS, placeRecord, type PlaceKind } from "./places.ts";
import { PREP_RADIUS_KM } from "./prep.ts";
import { chooseActor, runWithFallback, sommelierCandidates, type RunPort, type StorePort } from "./sommelier.ts";

export const LIVE_MIN_INTERVAL_MS = 10 * 60_000;
/** Needs a places run can answer live, and the record kind each one fills. */
export const LIVE_KINDS: Readonly<Partial<Record<NeedKind, PlaceKind>>> = {
  pharmacy_24h: "pharmacy",
  parking: "parking",
  hotel_near: "hotel",
  urgent_care: "urgent_care",
  pet_boarding: "pet_boarding",
  grocery_24h: "grocery",
  gas_station_24h: "gas_station",
  laundromat: "laundromat",
};

export interface LivePort {
  store: StorePort;
  runs: RunPort;
  upsert(index: string, namespace: string, records: readonly PineconeRecord[]): Promise<void>;
}
export interface LiveResult {
  answer: LogisticsAnswer;
  /** Validated records from the run. */
  records: number;
  /** Records kept in city memory (both indexes): `records`, or 0 when the upsert failed. */
  kept: number;
  upsert_error: string | null;
}

/** A places need with a live recipe, at a place with coordinates (page facts come from the prep, never live). */
export function canAnswerLive(q: Pick<LogisticsQuery, "need">, place: Place): boolean {
  return LIVE_KINDS[q.need] !== undefined && place.lat !== null && place.lon !== null;
}

/** Throws when canAnswerLive is false or no Actor answered. */
export async function liveAnswer(port: LivePort, q: LogisticsQuery, place: Place, namespace: string, tz: string, now: Date): Promise<LiveResult> {
  const kind = LIVE_KINDS[q.need];
  if (!kind || place.lat === null || place.lon === null) throw new RangeError(`${q.need} at ${place.id}: no live recipe or no coordinates`);
  const t0 = performance.now();
  const spec = PLACE_KINDS[kind];
  const choice = await chooseActor(port.store, "places", `${spec.query} near a hospital open tonight`, `google maps ${kind.replace("_", " ")}`);
  const r = await runWithFallback(port.runs, choice, "places", { query: spec.query, lat: place.lat, lng: place.lon, radiusKm: PREP_RADIUS_KM, startUrls: [] });
  const meta = { runId: r.run.id, datasetId: r.run.defaultDatasetId, actorId: r.card.actor, query: spec.query, fetchedAt: now, tz };
  const records = r.items.flatMap((it) => {
    const v = placeRecord(it, kind, place, meta);
    return v.ok ? [v.record] : [];
  });
  const upsertError = records.length
    ? await Promise.all([port.upsert(CITY_INDEX.dense, namespace, records), port.upsert(CITY_INDEX.sparse, namespace, records)]).then(
        () => null,
        (err: Error) => err.message,
      )
    : null;
  const answer = answerFromRecords({ query_id: q.query_id, need: q.need, place, now }, records.map((rec) => ({ id: rec._id, fields: rec })), t0);
  return {
    answer: { ...answer, source: answer.answer ? "live" : "none", cost_usd: Number(r.run.usageTotalUsd.toFixed(6)), candidates: sommelierCandidates(choice), actor: r.card.actor },
    records: records.length,
    kept: upsertError === null ? records.length : 0,
    upsert_error: upsertError,
  };
}
