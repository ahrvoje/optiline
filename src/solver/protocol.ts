/**
 * Messages between the page and the solver worker.
 *
 * One worker serves one (track, vehicle) pair. The page tags each request
 * with an id and ignores replies whose id is not the current one for that
 * kind of request. A running solve is stopped by terminating the worker.
 */
import type { CompiledTrackJson, VehicleSettings } from "@/model/contracts";
import type { OvertakeSettings, Side } from "@/solver/analysis";
import type { OvertakeDemoData } from "@/solver/overtake-demo";

export type SolverCommand =
  | { type: "init"; track: CompiledTrackJson; vehicle: VehicleSettings }
  | { type: "baseline"; id: number }
  | { type: "optimize"; id: number }
  | { type: "secondary"; id: number; settings: OvertakeSettings }
  | { type: "real"; id: number }
  | { type: "overtake"; id: number; corners: number[]; settings: OvertakeSettings };

/** A verified trajectory packed into transferable arrays. */
export interface TrajectoryMessage {
  lapTime: number;
  lineLengthM: number;
  minClearanceM: number;
  verified: boolean;
  /** Lap time of the solver transcription, before independent evaluation. */
  solverLapTime: number;
  iterations: number;
  solveMs: number;
  /** Dense path, 5 values per sample: x, y, tx, ty, kappa. */
  pathSamples: Float64Array;
  /** Profile nodes, 7 values per node, in ProfileNodeJson field order. */
  profileNodes: Float64Array;
  /** Track distance of each dense sample along the reference line, m. */
  trackDistance: Float64Array;
  /** Braking intervals as pairs of dense sample indices. */
  brakingRanges: Uint32Array;
}

export interface CornerMessage {
  index: number;
  label: string;
  name: string;
  direction: "L" | "R";
  /** Station range and apex on the solver grid. */
  start: number;
  end: number;
  apex: number;
  angleDeg: number;
  minRadiusM: number;
  /** Braking zone of the primary line that belongs to this corner. */
  hasBraking: boolean;
  /** True if braking for this corner starts inside the previous corner's exit. */
  followOn: boolean;
  entrySpeedKmh: number;
  minSpeedKmh: number;
  brakingBeforeM: number;
  brakingInsideM: number;
  lateralUseAtOnset: number;
  lateralUseMean: number;
  /** On-track passes at this corner in the 2026 race; null without race data or for a corner that is not analyzed. */
  realPasses: number | null;
}

export interface OvertakeMessage {
  cornerIndex: number;
  side: Side;
  /** Side-by-side zone on the solver grid, or -1 if a second car does not fit. */
  zoneStart: number;
  zoneEnd: number;
  sharedBrakingM: number;
  windowStart: number;
  windowEnd: number;
  criticalGapS: number;
  requiredAdvantage: number;
  requiredLapGainS: number;
  /** Expected on-track passes per race at this corner (model calibrated on the 2026 races). */
  expectedPasses: number;
  /** Attacker path of the equal-car attempt; null if a second car does not fit. */
  attackerPath: Float64Array | null;
  /** Both cars of that attempt in the approach window, for the looped demonstration. */
  demo: OvertakeDemoData | null;
}

export type SolverEvent =
  | { type: "baseline"; id: number; trajectory: TrajectoryMessage }
  | { type: "progress"; id: number; iteration: number; lapTime: number; path: Float64Array | null }
  | { type: "optimized"; id: number; trajectory: TrajectoryMessage; corners: CornerMessage[]; stepM: number }
  | { type: "secondary"; id: number; trajectory: TrajectoryMessage }
  /** The model car on the real line, within `toleranceM` of it; null if the track has no real line or no verified lap exists. */
  | { type: "real"; id: number; run: { trajectory: TrajectoryMessage; toleranceM: number } | null }
  | { type: "overtakeProgress"; id: number; cornerIndex: number; done: number; total: number }
  | { type: "overtake"; id: number; result: OvertakeMessage; remaining: number }
  | { type: "error"; id: number; message: string };
