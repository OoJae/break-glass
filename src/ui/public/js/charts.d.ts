// Types for charts.js.
import type { MetricsReport } from "../../../shared/contracts.ts";
import type { VNode } from "./render.js";

export declare function renderCharts(report: MetricsReport | null): VNode[];
