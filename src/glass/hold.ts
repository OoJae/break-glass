/**
 * The glass keeps its Sprite awake for the whole incident (BUILD_SPEC §2.6): a cold Sprite is suspended with RAM intact,
 * but a glass that sleeps cannot answer the door, write the timeline or expire itself on time.
 */
import { heartbeat } from "../core/sprite.ts";

export interface Hold {
  release(): Promise<void>;
}

/** A Tasks-API hold named "glass": 5-minute expiry, refreshed every 60 s (src/core/sprite.ts heartbeat()). */
export function spriteHold(name = "glass"): Hold {
  return { release: heartbeat(name) };
}
