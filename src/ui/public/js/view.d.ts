// Types for view.js.
import type { State, Panel } from "./store.js";
import type { JoinModel, VNode, LogisticsForm } from "./render.js";

export interface ViewContext {
  focus: string | null;
  now: number;
  /** true on /drill (actions), false on a replay. */
  live: boolean;
  token?: string | null;
  busy?: ReadonlySet<string>;
  join?: JoinModel | null;
  box?: "fake" | "gateway" | null;
  places?: ReadonlyArray<{ id: string; name: string }>;
  logistics?: LogisticsForm;
  ownQueries?: readonly string[];
  pendingAsks?: readonly string[];
}
export declare function panelNodes(panel: Panel, state: State, ctx: ViewContext): VNode[] | null;
