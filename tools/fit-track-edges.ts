// Corrects the track edges of each circuit with the driven line of the fastest 2026 qualifying laps.
// Run: npx vite-node --config vitest.config.ts tools/fit-track-edges.ts
//      node tools/build-circuits.mjs
// then the calibrations (tools/calibrate-circuits.ts, tools/calibrate-overtakes.ts).
// It writes tracks/source/edge-corrections-2026.json: for each circuit the change of the left and
// the right edge distance at every centerline point of circuit-data.ts. The centerline points do
// not move, so the real line, the turn distances and the pass positions stay valid.
//
// Why. The centerlines come from maps and were smoothed, and the position data has its own frame:
// after the best rigid fit the two shapes still differ by some metres, slowly along the lap. The
// driven line itself is known to about 0.5 m. The correction has two steps, and it does not use
// the optimal line of the model:
// 1. Sideways shift, width unchanged. In each stretch of the lap the drivers use a band of the
//    track. The track is moved sideways until this band has the same room to the left limit and to
//    the right limit. The shift changes slowly along the lap, and it is small where the drivers
//    use little of the width (a straight tells nothing about the position of the edges).
// 2. More width. Where the real car is still outside a limit, that edge moves out to it.
// What it cannot do: the real line is too rough to give the shape of a corner, and it does not
// show an edge that the drivers do not reach. So the correction never makes the track narrower.
// Each step is kept only if the solver finds a verified optimal line on the corrected track. If
// not, the step is tried again at a smaller share (SHARES), down to no correction.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { CIRCUIT_DATA } from "@/model/circuit-data";
import { CIRCUIT_TRACKS } from "@/model/circuits";
import { dynamicsFromVehicle } from "@/solver/lap-model";
import { offsetBounds } from "@/solver/min-time";
import { gridFromOutline } from "@/solver/track-grid";
import { solverStepM } from "@/solver/track-model";
import { solveTrajectory } from "@/solver/trajectory";

const watchdog = setTimeout(() => { console.error("time limit reached"); process.exit(2); }, 9 * 60 * 1000);

/** The band that the drivers use at a place is taken from the lap within this distance of it, m. */
const WINDOW_M = Number(process.env.EDGE_WINDOW_M ?? 100);
/** Length scale of the smoothing of the shift along the track, m. */
const SMOOTH_M = Number(process.env.EDGE_SMOOTH_M ?? 50);
/** Smallest distance from the centerline to an edge after the shift: the half width of the car plus this, m. */
const SIDE_MARGIN_M = 0.3;
/** More width is spread over this distance to each side of the place that needs it, m. */
const WIDEN_SPREAD_M = 10;
/**
 * Circuits that keep their source edges. Check of a correction: the speed of the model against the
 * measured speed of the pole lap (tools/calibrate-vehicle.ts with all circuits, 0 rounds). On 19
 * circuits the correction changed the speed RMS by less than 0.6 km/h. On the Madring it went from
 * 34.9 to 41.4 km/h: the model then takes Turn 5 at 302 km/h, the real cars at 121 km/h. The shape
 * of that centerline is wrong, which an edge correction cannot repair.
 */
const EXCLUDED = new Set(["madring"]);
/** Shares of a correction step, tried in this order until the optimal line on the result is verified. */
const SHARES = [1, 0.75, 0.5, 0.25, 0];

interface Correction { key: string; pointCount: number; leftM: number[]; rightM: number[]; }
const file = new URL("../tracks/source/edge-corrections-2026.json", import.meta.url);
const stored: Record<string, Correction> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const result: Record<string, Correction> = {};
/** One key for this run; the build copies it into circuit-data.ts, which shows that the two files agree. */
const key = new Date().toISOString();

CIRCUIT_DATA.forEach((data, index) => {
  const real = data.realOffsetsM;
  if (real === null || EXCLUDED.has(data.id)) return;
  const n = data.x.length, before = stored[data.id];
  // circuit-data.ts must hold the edges that this correction file made, or the uncorrected edges are unknown.
  if ((before?.key ?? null) !== data.edgeCorrectionKey) throw new Error(`${data.id}: run tools/build-circuits.mjs first`);
  const baseLeft = data.left.map((value, i) => value - (before?.leftM[i] ?? 0));
  const baseRight = data.right.map((value, i) => value - (before?.rightM[i] ?? 0));
  const left = [...baseLeft], right = [...baseRight];
  const track = CIRCUIT_TRACKS[index]!, vehicle = track.vehiclePreset!, dyn = dynamicsFromVehicle(vehicle);
  // Share of the lap at each centerline point.
  const distance = [0];
  for (let i = 0; i < n; i++) distance.push(distance[i]! + Math.hypot(data.x[(i + 1) % n]! - data.x[i]!, data.y[(i + 1) % n]! - data.y[i]!));
  const share = distance.slice(0, n).map(value => value / distance[n]!);
  /** Value of a cyclic series with equal steps at a share of the lap. */
  const at = (series: ArrayLike<number>, lapShare: number): number => {
    const position = lapShare * series.length, i = Math.floor(position) % series.length;
    return series[i]! + (position - Math.floor(position)) * (series[(i + 1) % series.length]! - series[i]!);
  };

  /** The present edges at the solver stations: limits of the car centre and the real line. */
  const stations = () => {
    const grid = gridFromOutline({ ...track.outline!, left, right }, solverStepM(track)), count = grid.count;
    const lower = new Float64Array(count), upper = new Float64Array(count);
    offsetBounds(grid, dyn, null, {}, lower, upper);
    // The points are not at equal steps: find the real offset of a station between its two points.
    const realAt = new Float64Array(count);
    for (let j = 0, i = 0; j < count; j++) {
      const lapShare = j / count;
      while (i + 1 < n && share[i + 1]! <= lapShare) i++;
      const next = (i + 1) % n, span = (i + 1 < n ? share[i + 1]! : 1) - share[i]!;
      realAt[j] = real[i]! + (lapShare - share[i]!) / span * (real[next]! - real[i]!);
    }
    return { grid, count, lower, upper, realAt };
  };
  /** Optimal line on the present edges against the real line. */
  const compare = (state: ReturnType<typeof stations>) => {
    const solved = solveTrajectory(state.grid, vehicle);
    let square = 0, outside = 0;
    for (let j = 0; j < state.count; j++) {
      square += (solved.offsets[j]! - state.realAt[j]!) ** 2;
      if (state.realAt[j]! > state.upper[j]! + 0.05 || state.realAt[j]! < state.lower[j]! - 0.05) outside++;
    }
    return { rms: Math.sqrt(square / state.count), outside: 100 * outside / state.count, lapTime: solved.profile.lapTime, verified: solved.verified };
  };
  /** Adds the largest share of a change of the two edges (per centerline point) that the solver verifies. */
  const applyVerified = (moreLeft: number[], moreRight: number[]): { share: number; state: ReturnType<typeof stations>; found: ReturnType<typeof compare> } => {
    const fromLeft = [...left], fromRight = [...right];
    for (const part of SHARES) {
      for (let i = 0; i < n; i++) { left[i] = fromLeft[i]! + part * moreLeft[i]!; right[i] = fromRight[i]! + part * moreRight[i]!; }
      const state = stations();
      let found: ReturnType<typeof compare> | null = null;
      try { found = compare(state); } catch { /* no line on these edges */ }
      if (found?.verified) return { share: part, state, found };
    }
    throw new Error(`${data.id}: the edges before the step have no verified line`);
  };

  const source = stations(), first = compare(source);
  if (!first.verified) throw new Error(`${data.id}: the source edges have no verified line`);
  // Step 1: sideways shift.
  const shiftAt: number[] = [];
  {
    const { grid, count, lower, upper, realAt } = source, reach = Math.round(WINDOW_M / grid.stepM);
    const shift = Float64Array.from({ length: count }, (_, j) => {
      // Nearest approach of the real line to each limit, and the band that it uses, near this station.
      let overLeft = -Infinity, overRight = Infinity, top = -Infinity, bottom = Infinity, room = 0;
      for (let m = -reach; m <= reach; m++) {
        const s = (j + m + count) % count;
        overLeft = Math.max(overLeft, realAt[s]! - upper[s]!); overRight = Math.min(overRight, realAt[s]! - lower[s]!);
        top = Math.max(top, realAt[s]!); bottom = Math.min(bottom, realAt[s]!); room += upper[s]! - lower[s]!;
      }
      // Equal room on both sides; in full only if the band is as wide as the room for the car centre.
      return 0.5 * (overLeft + overRight) * Math.min(1, (top - bottom) / (room / (2 * reach + 1)));
    });
    const width = Math.round(3 * SMOOTH_M / grid.stepM);
    const smooth = Float64Array.from(shift, (_, j) => {
      let sum = 0, weight = 0;
      for (let m = -width; m <= width; m++) {
        const w = Math.exp(-0.5 * (m * grid.stepM / SMOOTH_M) ** 2);
        sum += w * shift[(j + m + count) % count]!; weight += w;
      }
      return sum / weight;
    });
    // At the centerline points; both edges stay beside the centerline.
    const least = dyn.halfWidth + SIDE_MARGIN_M;
    for (let i = 0; i < n; i++) {
      shiftAt.push(Math.max(Math.min(least, left[i]!) - left[i]!, Math.min(right[i]! - Math.min(least, right[i]!), at(smooth, share[i]!))));
    }
  }
  const shiftStep = applyVerified(shiftAt, shiftAt.map(value => -value));
  let largestShift = 0, shiftSquare = 0;
  for (let i = 0; i < n; i++) { const value = left[i]! - baseLeft[i]!; largestShift = Math.max(largestShift, Math.abs(value)); shiftSquare += value * value; }

  // Step 2: more width where the real car is outside a limit: the need, spread to each side and averaged.
  const second = shiftStep.found;
  const { grid, count, lower, upper, realAt } = shiftStep.state, spread = Math.round(WIDEN_SPREAD_M / grid.stepM);
  const widen = (need: (j: number) => number): Float64Array => {
    const raw = Float64Array.from({ length: count }, (_, j) => Math.max(0, need(j)));
    const wide = raw.map((_, j) => { let top = 0; for (let m = -spread; m <= spread; m++) top = Math.max(top, raw[(j + m + count) % count]!); return top; });
    return wide.map((_, j) => { let sum = 0; for (let m = -spread; m <= spread; m++) sum += wide[(j + m + count) % count]!; return sum / (2 * spread + 1); });
  };
  const moreLeft = widen(j => realAt[j]! - upper[j]!), moreRight = widen(j => lower[j]! - realAt[j]!);
  const widenStep = applyVerified(share.map(value => at(moreLeft, value)), share.map(value => at(moreRight, value)));
  const last = widenStep.found;
  let largestWiden = 0;
  for (let i = 0; i < n; i++) largestWiden = Math.max(largestWiden, widenStep.share * at(moreLeft, share[i]!), widenStep.share * at(moreRight, share[i]!));
  result[data.id] = {
    key, pointCount: n,
    leftM: left.map((value, i) => Number((value - baseLeft[i]!).toFixed(2))),
    rightM: right.map((value, i) => Number((value - baseRight[i]!).toFixed(2))),
  };
  console.log(data.id.padEnd(18),
    "| shift RMS m", Math.sqrt(shiftSquare / n).toFixed(2), "largest", largestShift.toFixed(2),
    "| more width, largest m", largestWiden.toFixed(2),
    "| real outside %", first.outside.toFixed(0), "->", second.outside.toFixed(0), "->", last.outside.toFixed(0),
    "| real to optimal RMS m", first.rms.toFixed(2), "->", second.rms.toFixed(2), "->", last.rms.toFixed(2),
    "| lap s", first.lapTime.toFixed(2), "->", last.lapTime.toFixed(2),
    shiftStep.share < 1 || widenStep.share < 1 ? `| REDUCED: shift share ${shiftStep.share}, width share ${widenStep.share}` : "");
});
writeFileSync(file, JSON.stringify(result, null, 1).split("\n").join("\r\n") + "\r\n");
clearTimeout(watchdog);
