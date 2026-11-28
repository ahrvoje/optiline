/**
 * Solve, verify, and package one racing trajectory.
 *
 * The interior-point solver proposes a path. Verification is independent of
 * it: the path is resampled as a smooth dense curve, the lap time comes from
 * the display profile evaluator (`evaluateProfile`, conservative edge
 * curvature, implicit midpoint reach), and containment tests the swept vehicle
 * rectangle against the track edges directly. A containment miss tightens the solver margins at
 * the offending stations and the solve repeats, so a returned trajectory has
 * passed the check it reports.
 *
 * A trajectory is verified only if all of these hold: the solver converged,
 * the vehicle rectangle stays on the track, and the independent lap time
 * agrees with the solver's lap time within LAP_AGREEMENT. The last test fails
 * for a path that the dense curve cannot follow as the solver assumed, for
 * example a path with a sideways step.
 */
import type { VehicleSettings } from "@/model/contracts";
import { evaluateProfile, type EvaluatedProfile } from "@/optimizer/profile";
import type { CurvatureLineSpec } from "@/renderer/ph-tessellate";
import { dynamicsFromVehicle } from "@/solver/lap-model";
import { offsetBounds, solveMinTime, type MinTimeIteration, type MinTimeOptions, type MinTimeResult } from "@/solver/min-time";
import { fitClosedSpline, resampleByArcLength } from "@/solver/periodic-spline";
import type { TrackGrid } from "@/solver/track-grid";

export interface Trajectory {
  /** Lateral offset of the path at each grid station. */
  offsets: Float64Array;
  line: CurvatureLineSpec;
  /** Fractional grid station of each dense line sample. */
  lineStation: Float64Array;
  /** Independent speed profile; its lap time is the reported lap time. */
  profile: EvaluatedProfile;
  /** Smallest distance from the vehicle rectangle to a track edge. */
  minClearanceM: number;
  /** Lap time of the solver transcription, for the mesh-consistency report. */
  solverLapTime: number;
  iterations: number;
  solveMs: number;
  verified: boolean;
  /** Edge margins that the containment check added; reuse them for related solves. */
  marginLeft: Float64Array;
  marginRight: Float64Array;
}

export function denseSampleCount(lengthM: number): number {
  let count = 1024;
  while (count < 16384 && lengthM / count > 0.9) count *= 2;
  return count;
}

/** Smooth dense resampling of the path through the offset stations. */
export function sampleOffsetPath(
  grid: TrackGrid,
  offsets: ArrayLike<number>,
  sampleCount = denseSampleCount(grid.lengthM),
): { line: CurvatureLineSpec; lineStation: Float64Array } {
  const n = grid.count;
  const x = new Float64Array(n), y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    x[i] = grid.x[i]! - offsets[i]! * grid.ty[i]!;
    y[i] = grid.y[i]! + offsets[i]! * grid.tx[i]!;
  }
  const dense = resampleByArcLength(fitClosedSpline(x, y), sampleCount);
  const samples = new Float64Array(5 * sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[5 * i] = dense.x[i]!;
    samples[5 * i + 1] = dense.y[i]!;
    samples[5 * i + 2] = dense.tx[i]!;
    samples[5 * i + 3] = dense.ty[i]!;
    samples[5 * i + 4] = dense.kappa[i]!;
  }
  return {
    line: { kind: "curvature", pathLengthM: dense.lengthM, samples },
    lineStation: dense.sourceIndex,
  };
}

/** Signed lateral offset and station of a point relative to the reference line. */
function locate(grid: TrackGrid, x: number, y: number, hint: number): { station: number; offset: number } {
  const n = grid.count;
  let best = Infinity, bestStation = 0, bestOffset = 0;
  const centre = Math.round(hint);
  for (let delta = -6; delta <= 6; delta++) {
    const a = ((centre + delta) % n + n) % n;
    const b = a + 1 === n ? 0 : a + 1;
    const ex = grid.x[b]! - grid.x[a]!, ey = grid.y[b]! - grid.y[a]!;
    const squared = ex * ex + ey * ey;
    const t = Math.min(1, Math.max(0, ((x - grid.x[a]!) * ex + (y - grid.y[a]!) * ey) / squared));
    const cx = grid.x[a]! + t * ex, cy = grid.y[a]! + t * ey;
    const distance = (x - cx) ** 2 + (y - cy) ** 2;
    if (distance < best) {
      best = distance;
      bestStation = a + t;
      // Chord sagitta of the reference arc: the true line bulges toward its centre.
      const kappa = (1 - t) * grid.kappa[a]! + t * grid.kappa[b]!;
      const sagitta = 0.5 * kappa * t * (1 - t) * squared;
      bestOffset = (ex * (y - cy) - ey * (x - cx)) / Math.sqrt(squared) - sagitta;
    }
  }
  return { station: bestStation, offset: bestOffset };
}

const SIDE_FRACTIONS = [-1, -0.5, 0, 0.5, 1];

export interface ContainmentReport {
  minClearanceM: number;
  /** Largest edge violation attributed to each grid station, per side. */
  missLeft: Float64Array;
  missRight: Float64Array;
}

/** Test both long sides of the vehicle rectangle at every dense sample. */
export function checkContainment(
  grid: TrackGrid,
  vehicle: VehicleSettings,
  line: CurvatureLineSpec,
  lineStation: ArrayLike<number>,
): ContainmentReport {
  const n = grid.count;
  const halfLength = vehicle.lengthM / 2 + vehicle.safetyMarginM;
  const halfWidth = vehicle.widthM / 2 + vehicle.safetyMarginM;
  const missLeft = new Float64Array(n), missRight = new Float64Array(n);
  let minClearanceM = Infinity;
  const count = line.samples.length / 5;
  for (let sample = 0; sample < count; sample++) {
    const x = line.samples[5 * sample]!, y = line.samples[5 * sample + 1]!;
    const tx = line.samples[5 * sample + 2]!, ty = line.samples[5 * sample + 3]!;
    for (const side of [-1, 1]) {
      for (const fraction of SIDE_FRACTIONS) {
        const px = x + fraction * halfLength * tx - side * halfWidth * ty;
        const py = y + fraction * halfLength * ty + side * halfWidth * tx;
        const located = locate(grid, px, py, lineStation[sample]!);
        const a = Math.floor(located.station) % n, b = a + 1 === n ? 0 : a + 1;
        const t = located.station - Math.floor(located.station);
        const leftClearance = (1 - t) * grid.limitLeft[a]! + t * grid.limitLeft[b]! - located.offset;
        const rightClearance = (1 - t) * grid.limitRight[a]! + t * grid.limitRight[b]! + located.offset;
        const home = Math.round(lineStation[sample]!) % n;
        if (leftClearance < minClearanceM) minClearanceM = leftClearance;
        if (rightClearance < minClearanceM) minClearanceM = rightClearance;
        if (-leftClearance > missLeft[home]!) missLeft[home] = -leftClearance;
        if (-rightClearance > missRight[home]!) missRight[home] = -rightClearance;
      }
    }
  }
  return { minClearanceM, missLeft, missRight };
}

export interface TrajectoryOptions extends MinTimeOptions {
  /** Called with intermediate solver states. Return false to stop. */
  onProgress?: (state: MinTimeIteration) => boolean | void;
  /** Profile mesh of the independent evaluation. */
  profileEdges?: number;
}

/** Evaluate a fixed offset path with the independent evaluator. */
export function evaluateOffsetPath(
  grid: TrackGrid,
  vehicle: VehicleSettings,
  offsets: ArrayLike<number>,
  profileEdges?: number,
): Pick<Trajectory, "line" | "lineStation" | "profile" | "minClearanceM"> {
  const { line, lineStation } = sampleOffsetPath(grid, offsets);
  const profile = evaluateProfile(line, vehicle, profileEdges ?? line.samples.length / 5);
  const containment = checkContainment(grid, vehicle, line, lineStation);
  return { line, lineStation, profile, minClearanceM: containment.minClearanceM };
}

const MAX_TIGHTENING_ROUNDS = 6;
/** Largest relative difference between the independent lap time and the solver's lap time. */
export const LAP_AGREEMENT = 0.005;
/** Largest change of the edge margin along the track, m per m. */
const MARGIN_TAPER = 0.1;

export function solveTrajectory(
  grid: TrackGrid,
  vehicle: VehicleSettings,
  options: TrajectoryOptions = {},
): Trajectory {
  const started = performance.now();
  const dyn = dynamicsFromVehicle(vehicle);
  const n = grid.count;
  const marginLeft = Float64Array.from({ length: n }, (_, i) => options.marginLeft?.[i] ?? 0);
  const marginRight = Float64Array.from({ length: n }, (_, i) => options.marginRight?.[i] ?? 0);
  let iterations = 0;
  let last: { result: MinTimeResult; line: CurvatureLineSpec; lineStation: Float64Array; minClearanceM: number } | null = null;
  const finish = (state: NonNullable<typeof last>): Trajectory => {
    const profile = evaluateProfile(state.line, vehicle, options.profileEdges ?? state.line.samples.length / 5);
    return {
      offsets: state.result.offsets,
      line: state.line,
      lineStation: state.lineStation,
      profile,
      minClearanceM: state.minClearanceM,
      solverLapTime: state.result.lapTime,
      iterations,
      solveMs: performance.now() - started,
      verified: state.result.converged && state.minClearanceM >= 0 &&
        Math.abs(profile.lapTime - state.result.lapTime) <= LAP_AGREEMENT * profile.lapTime,
      marginLeft,
      marginRight,
    };
  };
  for (let round = 0; ; round++) {
    let result: MinTimeResult;
    try {
      result = solveMinTime(grid, dyn, {
        ...options,
        marginLeft,
        marginRight,
        ...(options.onProgress ? { onIteration: options.onProgress } : {}),
      });
    } catch (error) {
      // The tightened margins left no drivable line: report the last line, which failed its check.
      if (last === null) throw error;
      return finish(last);
    }
    iterations += result.iterations;
    const { line, lineStation } = sampleOffsetPath(grid, result.offsets);
    const containment = checkContainment(grid, vehicle, line, lineStation);
    last = { result, line, lineStation, minClearanceM: containment.minClearanceM };
    if (containment.minClearanceM >= 0 || round === MAX_TIGHTENING_ROUNDS) return finish(last);
    // Tighten the margin around every station that missed, then solve again.
    // Beyond three stations the push falls off at MARGIN_TAPER, so a large miss
    // does not put a step into the limit. If a miss is still there after two
    // rounds, the car misses with a corner while its center is clear of the
    // limit (it crosses the track at an angle): the limit then moves to the
    // present line first.
    const stubborn = round >= 2;
    const trackLow = new Float64Array(n), trackHigh = new Float64Array(n);
    offsetBounds(grid, dyn, null, { marginLeft, marginRight }, trackLow, trackHigh);
    for (const [miss, margin, slack] of [
      [containment.missLeft, marginLeft, (k: number): number => trackHigh[k]! - result.offsets[k]!],
      [containment.missRight, marginRight, (k: number): number => result.offsets[k]! - trackLow[k]!],
    ] as const) {
      const extra = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        if (!(miss[i]! > 0)) continue;
        const full = 1.25 * miss[i]! + 0.002, taper = Math.ceil(full / (MARGIN_TAPER * grid.stepM));
        for (let delta = -3 - taper; delta <= 3 + taper; delta++) {
          const k = ((i + delta) % n + n) % n;
          const push = full - Math.max(0, Math.abs(delta) - 3) * MARGIN_TAPER * grid.stepM;
          if (push > 0) extra[k] = Math.max(extra[k]!, (stubborn ? Math.max(0, slack(k)) : 0) + push);
        }
      }
      for (let i = 0; i < n; i++) margin[i] = margin[i]! + extra[i]!;
      if (!stubborn) continue;
      // Keep the margin free of steps: no station lies more than the taper below a neighbour.
      const drop = MARGIN_TAPER * grid.stepM;
      for (let pass = 0; pass < 2 * n; pass++) {
        const i = pass % n, before = i === 0 ? n - 1 : i - 1;
        margin[i] = Math.max(margin[i]!, margin[before]! - drop);
      }
      for (let pass = 2 * n - 1; pass >= 0; pass--) {
        const i = pass % n, after = i + 1 === n ? 0 : i + 1;
        margin[i] = Math.max(margin[i]!, margin[after]! - drop);
      }
    }
  }
}
