/**
 * Looped two-car demonstration of an overtake attempt at one corner.
 *
 * The solver gives each car a path and a time at every station of the approach
 * window. It does not model contact between the cars. The demonstration adds
 * two rules, for the animation only:
 * - A car does not drive through the other. Where the two paths are less than
 *   a car width apart, the car behind stays one car length behind.
 * - The car that does not own the corner at the squeeze point gives way. It
 *   falls back before the squeeze point and follows through the corner.
 *
 * The attacker owns the corner if it reaches the squeeze point no later than
 * the leader plus the claim allowance. That is the pass criterion of the
 * overtake analysis, so the demonstration and the analysis agree by design.
 */
import type { LineState, OvertakeResult } from "@/solver/analysis";
import type { TrackGrid } from "@/solver/track-grid";

/** Values per station in the `leader` and `attacker` arrays: x, y, elapsed time. */
const FIELDS = 3;
/** Clear distance that the following car keeps behind the car ahead, m. */
export const FOLLOW_GAP_M = 1;
/** Clearance beyond the car width that counts as "paths apart", m. */
const SIDE_CLEARANCE_M = 0.15;
/** The loop shows this much track before brake onset and after the corner end, m. */
const LEAD_IN_M = 300, LEAD_OUT_M = 150;

export interface OvertakeDemoData {
  stepM: number;
  /** Window stations from the approach start: x, y, elapsed time of each car on its own. */
  leader: Float64Array;
  attacker: Float64Array;
  /** Window indices of brake onset, squeeze point, and corner end. */
  onset: number;
  squeeze: number;
  cornerEnd: number;
  /** Leader speed at the approach start, m/s. */
  startSpeedMps: number;
  /** Time by which the attacker may trail at the squeeze point and still own the corner, s. */
  claimAllowanceS: number;
}

/** Path and times of both cars in the approach window of an equal-car attempt; null without a side-by-side zone. */
export function overtakeDemoData(
  grid: TrackGrid,
  primary: LineState,
  result: OvertakeResult,
  claimLagM: number,
): OvertakeDemoData | null {
  const attempt = result.equalCars, range = result.zone.range;
  if (attempt === null || range === null) return null;
  const n = grid.count, start = result.windowStart;
  const index = (station: number): number => ((station - start) % n + n) % n;
  const count = index(result.windowEnd) + 1;
  const pack = (state: LineState): Float64Array => {
    const out = new Float64Array(FIELDS * count);
    for (let k = 0; k < count; k++) {
      const i = (start + k) % n;
      out[FIELDS * k] = grid.x[i]! - state.offsets[i]! * grid.ty[i]!;
      out[FIELDS * k + 1] = grid.y[i]! + state.offsets[i]! * grid.tx[i]!;
      out[FIELDS * k + 2] = state.time[i]! - state.time[start]! + (start + k >= n ? state.lapTime : 0);
    }
    return out;
  };
  return {
    stepM: grid.stepM,
    leader: pack(primary),
    attacker: pack(attempt.state),
    onset: index(result.braking.zone ? result.braking.zone.start : result.corner.start),
    squeeze: index(range.end),
    cornerEnd: index(result.corner.end),
    startSpeedMps: Math.sqrt(primary.q[start]!),
    claimAllowanceS: claimLagM / Math.sqrt(primary.q[range.end]!),
  };
}

const stationCount = (data: OvertakeDemoData): number => data.leader.length / FIELDS;
const ownTime = (track: Float64Array, k: number): number => track[FIELDS * k + 2]!;

/** Largest starting gap from which the attacker owns the corner, s. */
export function demoCriticalGap(data: OvertakeDemoData): number {
  return ownTime(data.leader, data.squeeze) + data.claimAllowanceS - ownTime(data.attacker, data.squeeze);
}

/** Smallest starting gap that two cars on one line can have: nose to tail plus the follow gap, s. */
export function demoMinimumGap(data: OvertakeDemoData, carLengthM: number): number {
  return (carLengthM + FOLLOW_GAP_M) / data.startSpeedMps;
}

export interface DemoExample { id: "pass" | "short"; gapS: number; }

/**
 * Starting gaps worth showing: one just inside the critical gap (the pass) and
 * one clearly outside it (the attempt that falls short). The pass is left out
 * where its start would put the cars closer than nose to tail.
 */
export function demoExamples(data: OvertakeDemoData, carLengthM: number): DemoExample[] {
  const critical = demoCriticalGap(data), minimum = demoMinimumGap(data, carLengthM);
  const examples: DemoExample[] = [];
  if (critical - 0.02 >= minimum) examples.push({ id: "pass", gapS: critical - 0.02 });
  examples.push({ id: "short", gapS: Math.max(minimum, critical + 0.15) });
  return examples;
}

export interface DemoRun {
  gapS: number;
  /** Time of each car at every window station, after the two animation rules. */
  leaderTime: Float64Array;
  attackerTime: Float64Array;
  /** True if the attacker owns the corner at the squeeze point. */
  passed: boolean;
  /** Window stations and times that the loop shows. */
  first: number;
  last: number;
  startS: number;
  endS: number;
}

/** Time of a car at a fractional station; -Infinity before the window, extrapolated after it. */
function timeAt(times: Float64Array, position: number): number {
  const top = times.length - 1;
  if (position < 0) return -Infinity;
  if (position >= top) return times[top]! + (position - top) * (times[top]! - times[top - 1]!);
  const k = Math.floor(position), u = position - k;
  return times[k]! + u * (times[k + 1]! - times[k]!);
}

/** Fractional station of a car at a time; clamped to the window. */
function stationAt(times: Float64Array, time: number): number {
  const top = times.length - 1;
  if (time <= times[0]!) return 0;
  if (time >= times[top]!) return top;
  let lo = 0, hi = top;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (times[mid]! <= time) lo = mid; else hi = mid; }
  return lo + (time - times[lo]!) / Math.max(times[hi]! - times[lo]!, 1e-12);
}

export function simulateDemo(
  data: OvertakeDemoData,
  gapS: number,
  car: { lengthM: number; widthM: number },
): DemoRun {
  const m = stationCount(data), squeeze = data.squeeze;
  const distance = (a: Float64Array, i: number, b: Float64Array, j: number): number =>
    Math.hypot(a[FIELDS * i]! - b[FIELDS * j]!, a[FIELDS * i + 1]! - b[FIELDS * j + 1]!);
  const apart = (k: number): boolean => distance(data.leader, k, data.attacker, k) >= car.widthM + SIDE_CLEARANCE_M;
  /**
   * Stations that a car at station k of `own` must stay behind a car on `other`:
   * the centers are then a car length plus the follow gap apart. Station counts
   * alone are not enough, because stations lie closer together on the inside of a corner.
   */
  const followStations = (own: Float64Array, other: Float64Array): Float64Array => {
    const clear = car.lengthM + FOLLOW_GAP_M, out = new Float64Array(m);
    for (let k = 0, j = 0; k < m; k++) {
      j = Math.max(j, k);
      while (j < m - 1 && distance(own, k, other, j) < clear) j++;
      const reached = distance(own, k, other, j);
      if (reached < clear) out[k] = j - k + (clear - reached) / data.stepM; // past the window end
      else if (j === k) out[k] = 0;
      else {
        const before = distance(own, k, other, j - 1);
        out[k] = j - 1 - k + (clear - before) / Math.max(reached - before, 1e-9);
      }
    }
    return out;
  };
  const ownTimes = (track: Float64Array): Float64Array => Float64Array.from({ length: m }, (_, k) => ownTime(track, k));
  const leaderOwn = ownTimes(data.leader), attackerOwn = ownTimes(data.attacker);

  /**
   * Times of a car that must not run into `ahead`. `offset(k)` is the distance in
   * stations that it keeps behind at station k; -Infinity means no limit there.
   */
  const behind = (
    own: Float64Array, startS: number, ahead: Float64Array, offset: (k: number) => number,
  ): Float64Array => {
    const out = new Float64Array(m);
    out[0] = Math.max(startS, timeAt(ahead, offset(0)));
    for (let k = 1; k < m; k++) {
      out[k] = Math.max(out[k - 1]! + own[k]! - own[k - 1]!, timeAt(ahead, k + offset(k)));
    }
    return out;
  };
  // Up to the squeeze point the attacker is the car behind wherever the paths are not apart.
  const attackerFollow = followStations(data.attacker, data.leader);
  const blocked = (k: number): number => apart(k) ? -Infinity : attackerFollow[k]!;
  const approach = behind(attackerOwn, gapS, leaderOwn, blocked);
  const passed = approach[squeeze]! <= leaderOwn[squeeze]! + data.claimAllowanceS;

  // The car that lost the corner falls back over the shared braking distance (at least 60 m)
  // and is a full follow distance behind from the squeeze point on.
  const rampStart = Math.max(0, Math.min(data.onset, squeeze - Math.round(60 / data.stepM)));
  const giveWay = (
    loser: Float64Array, winner: Float64Array, follow: Float64Array, before: (k: number) => number,
  ) => {
    // Distance of the losing car behind the winner, in stations (negative: ahead).
    const gap = (k: number): number => stationAt(winner, loser[k]!) - k;
    const span = Math.max(1, squeeze - rampStart);
    const from = gap(rampStart), to = follow[squeeze]!;
    // Closing rate at the ramp start, limited so that the cubic stays monotonic.
    let rate = rampStart > 0 ? (from - gap(rampStart - 1)) * span : 0;
    rate = (to - from) * rate <= 0 ? 0 : Math.sign(rate) * Math.min(Math.abs(rate), 3 * Math.abs(to - from));
    return (k: number): number => {
      if (k >= squeeze) return follow[k]!;
      if (k < rampStart) return before(k);
      // Cubic from the present gap and closing rate to the full follow distance at rest.
      const u = (k - rampStart) / span, u2 = u * u, u3 = u2 * u;
      const ramp = (2 * u3 - 3 * u2 + 1) * from + (u3 - 2 * u2 + u) * rate + (3 * u2 - 2 * u3) * to;
      return Math.max(before(k), ramp);
    };
  };
  let leaderTime: Float64Array, attackerTime: Float64Array;
  if (passed) {
    // The attacker is free after the squeeze point; the leader gives way.
    attackerTime = approach.slice();
    for (let k = squeeze + 1; k < m; k++) attackerTime[k] = attackerTime[k - 1]! + attackerOwn[k]! - attackerOwn[k - 1]!;
    leaderTime = behind(leaderOwn, 0, attackerTime,
      giveWay(leaderOwn, attackerTime, followStations(data.leader, data.attacker), () => -Infinity));
  } else {
    leaderTime = leaderOwn;
    attackerTime = behind(attackerOwn, gapS, leaderOwn, giveWay(approach, leaderOwn, attackerFollow, blocked));
  }
  const first = Math.max(0, data.onset - Math.round(LEAD_IN_M / data.stepM));
  const last = Math.min(m - 1, data.cornerEnd + Math.round(LEAD_OUT_M / data.stepM));
  return {
    gapS, leaderTime, attackerTime, passed, first, last,
    startS: Math.min(leaderTime[first]!, attackerTime[first]!),
    endS: Math.max(leaderTime[last]!, attackerTime[last]!),
  };
}

export interface DemoPose { x: number; y: number; tx: number; ty: number; }

/** Position and heading of a car at a time; null while the car is outside the window. */
export function demoPose(track: Float64Array, times: Float64Array, time: number): DemoPose | null {
  const top = times.length - 1;
  if (!(time >= times[0]!) || time > times[top]!) return null;
  const position = stationAt(times, time), k = Math.min(top - 1, Math.floor(position)), u = position - k;
  const px = (j: number): number => track[FIELDS * Math.min(top, Math.max(0, j))]!;
  const py = (j: number): number => track[FIELDS * Math.min(top, Math.max(0, j)) + 1]!;
  // Heading: central differences at both nodes, blended along the segment.
  const tx = (1 - u) * (px(k + 1) - px(k - 1)) + u * (px(k + 2) - px(k));
  const ty = (1 - u) * (py(k + 1) - py(k - 1)) + u * (py(k + 2) - py(k));
  const norm = Math.hypot(tx, ty) || 1;
  return { x: px(k) + u * (px(k + 1) - px(k)), y: py(k) + u * (py(k + 1) - py(k)), tx: tx / norm, ty: ty / norm };
}
