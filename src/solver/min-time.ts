/**
 * Minimum-lap-time solver: direct transcription with an interior-point method.
 *
 * Unknowns per track station: the lateral path offset n_i and the squared
 * speed q_i. The objective is the lap time plus a small curvature-rate
 * regularizer. Each segment carries the tire friction-ellipse constraint at
 * both of its ends and, optionally, the engine power limit. Track limits and
 * the speed ceiling are simple bounds.
 *
 * All constraints are inequalities and every iterate stays strictly feasible,
 * so the primal-dual Newton system condenses to one symmetric positive
 * definite cyclic band matrix. One iteration costs O(station count).
 */
import { LapModel, MAX_OFFSET_SLOPE, type Dynamics } from "@/solver/lap-model";
import type { TrackGrid } from "@/solver/track-grid";

export interface MinTimeOptions {
  /** Weight of the curvature-rate regularizer, in s m^3. */
  curvatureRateWeight?: number;
  maxIterations?: number;
  /** Barrier parameter range; the duality gap is about the barrier times the constraint count. */
  initialBarrier?: number;
  finalBarrier?: number;
  initialOffsets?: ArrayLike<number> | null;
  /** Extra clearance demanded at the left / right track edge per station. */
  marginLeft?: ArrayLike<number> | null;
  marginRight?: ArrayLike<number> | null;
  /** Optional corridor restriction on the path offset per station. */
  offsetMin?: ArrayLike<number> | null;
  offsetMax?: ArrayLike<number> | null;
  /** Stations whose offset is held at its initial value. */
  frozen?: ArrayLike<number> | null;
  /** Optional lap-time weight and drag multiplier of each segment. */
  segmentWeight?: Float64Array | null;
  dragScale?: Float64Array | null;
  /** Optional upper bound on the squared speed at each station. */
  speedLimit?: ArrayLike<number> | null;
  /** Called after every iteration; return false to stop early. */
  onIteration?: (state: MinTimeIteration) => boolean | void;
}

export interface MinTimeIteration {
  iteration: number;
  barrier: number;
  /** Objective time of the current strictly feasible iterate. */
  lapTime: number;
  offsets: Float64Array;
}

export interface MinTimeResult {
  offsets: Float64Array;
  /** Squared speed of the transcription at each station. */
  speedSquared: Float64Array;
  /** Objective time of the transcription (weighted if segment weights are set). */
  lapTime: number;
  iterations: number;
  converged: boolean;
  /** Lower and upper offset bounds used by the final solve. */
  lower: Float64Array;
  upper: Float64Array;
  model: LapModel;
}

/**
 * Chosen by test on Spa, Madring, and Silver Delta: below about 100 the path
 * curvature chatters between stations and the independent lap time is up to
 * 2 % worse than the transcription; above about 1000 the smoothing itself
 * costs lap time.
 */
export const DEFAULT_CURVATURE_RATE_WEIGHT = 300;

/** Symmetric positive-definite band matrix with in-place Cholesky. */
class BandMatrix {
  readonly count: number;
  readonly band: number;
  readonly lower: Float64Array;

  constructor(count: number, band: number) {
    this.count = count;
    this.band = band;
    this.lower = new Float64Array(count * (band + 1));
  }

  add(i: number, j: number, value: number): void {
    if (i < j) this.lower[j * (this.band + 1) + (j - i)] = this.lower[j * (this.band + 1) + (j - i)]! + value;
    else this.lower[i * (this.band + 1) + (i - j)] = this.lower[i * (this.band + 1) + (i - j)]! + value;
  }

  factor(): boolean {
    const n = this.count, band = this.band, width = band + 1, a = this.lower;
    for (let row = 0; row < n; row++) {
      const first = Math.max(0, row - band);
      const rowBase = row * width + row;
      for (let column = first; column <= row; column++) {
        let sum = a[rowBase - column]!;
        const columnBase = column * width + column;
        for (let k = Math.max(first, column - band); k < column; k++) {
          sum -= a[rowBase - k]! * a[columnBase - k]!;
        }
        if (column === row) {
          if (!(sum > 0)) return false;
          a[rowBase - column] = Math.sqrt(sum);
        } else {
          a[rowBase - column] = sum / a[columnBase - column]!;
        }
      }
    }
    return true;
  }

  solve(x: Float64Array): void {
    const n = this.count, band = this.band, width = band + 1, a = this.lower;
    for (let row = 0; row < n; row++) {
      let sum = x[row]!;
      const base = row * width + row;
      for (let k = Math.max(0, row - band); k < row; k++) sum -= a[base - k]! * x[k]!;
      x[row] = sum / a[base - row]!;
    }
    for (let row = n - 1; row >= 0; row--) {
      let sum = x[row]!;
      const last = Math.min(n - 1, row + band);
      for (let k = row + 1; k <= last; k++) sum -= a[k * width + (k - row)]! * x[k]!;
      x[row] = sum / a[row * width]!;
    }
  }
}

/** Narrowest offset band that the solver accepts at a station, m. */
const MIN_BAND_M = 0.02;

/** Offset bounds that keep the vehicle rectangle inside the track and its kerb allowance. */
export function offsetBounds(
  grid: TrackGrid,
  dyn: Dynamics,
  pathKappa: ArrayLike<number> | null,
  options: MinTimeOptions,
  lower: Float64Array,
  upper: Float64Array,
): void {
  const sagitta = 0.5 * dyn.halfLength * dyn.halfLength;
  for (let i = 0; i < grid.count; i++) {
    // The straight vehicle side cuts into the outer edge: of the curved track
    // and of the curved path whose tangent it follows.
    const track = grid.kappa[i]!;
    const path = pathKappa?.[i] ?? 0;
    let high = grid.limitLeft[i]! - dyn.halfWidth - sagitta * (Math.max(0, -track) + Math.max(0, -path)) -
      (options.marginLeft?.[i] ?? 0);
    let low = -(grid.limitRight[i]! - dyn.halfWidth - sagitta * (Math.max(0, track) + Math.max(0, path)) -
      (options.marginRight?.[i] ?? 0));
    if (high - low < MIN_BAND_M) { const middle = 0.5 * (low + high); low = middle - 0.5 * MIN_BAND_M; high = middle + 0.5 * MIN_BAND_M; }
    // A corridor limit never moves the car off the track: where it asks for more
    // than the track gives, the track limit holds and the car runs along the edge.
    const trackLow = low, trackHigh = high;
    if (options.offsetMax) high = Math.max(trackLow + MIN_BAND_M, Math.min(high, options.offsetMax[i]!));
    if (options.offsetMin) low = Math.min(trackHigh - MIN_BAND_M, Math.max(low, options.offsetMin[i]!));
    // Two corridor limits that contradict each other meet at their middle, inside the track.
    if (high - low < MIN_BAND_M) {
      const middle = Math.min(trackHigh - 0.5 * MIN_BAND_M, Math.max(trackLow + 0.5 * MIN_BAND_M, 0.5 * (low + high)));
      low = middle - 0.5 * MIN_BAND_M; high = middle + 0.5 * MIN_BAND_M;
    }
    lower[i] = low;
    upper[i] = high;
  }
}

/**
 * Make the start line drivable. A start line that was clamped into a corridor
 * has a sideways step where the corridor ends. Around every station that is
 * steeper than the slope limit or tighter than the turning limit, the offsets
 * are relaxed toward the line of least bending inside the limits (coordinate
 * descent on the sum of squared second differences), until no such station is
 * left. A start line without such a station is not changed.
 */
function relaxStartLine(
  model: LapModel,
  dyn: Dynamics,
  offsets: Float64Array,
  lower: Float64Array,
  upper: Float64Array,
  frozen: ArrayLike<number> | null,
  insetM: number,
): void {
  const n = offsets.length, stepM = model.grid.stepM;
  const reach = Math.max(8, Math.round(40 / stepM));
  const active = new Uint8Array(n);
  const wrap = (i: number): number => ((i % n) + n) % n;
  for (let round = 0; ; round++) {
    model.setPath(offsets);
    let defects = 0;
    for (let i = 0; i < n; i++) {
      const steep = Math.abs(offsets[wrap(i + 1)]! - offsets[i]!) > START_LIMIT_SHARE * MAX_OFFSET_SLOPE * stepM;
      if (!steep && !(Math.abs(model.kappa[i]!) > START_LIMIT_SHARE * dyn.kappaMax)) continue;
      defects++;
      for (let delta = -reach; delta <= reach; delta++) active[wrap(i + delta)] = 1;
    }
    if (defects === 0) return;
    if (round === START_ROUNDS) throw new Error("no drivable start line inside the limits");
    for (let sweep = 0; sweep < 100; sweep++) {
      for (let pass = 0; pass < n; pass++) {
        // Alternate the sweep direction, so the result has no bias along the track.
        const i = sweep % 2 === 0 ? pass : n - 1 - pass;
        if (!active[i] || frozen?.[i]) continue;
        const inset = Math.min(insetM, 0.25 * (upper[i]! - lower[i]!));
        const least = (4 * (offsets[wrap(i - 1)]! + offsets[wrap(i + 1)]!) - offsets[wrap(i - 2)]! - offsets[wrap(i + 2)]!) / 6;
        offsets[i] = Math.min(upper[i]! - inset, Math.max(lower[i]! + inset, least));
      }
    }
  }
}

/** A start line is relaxed until it uses at most this share of the slope and turning limits. */
const START_LIMIT_SHARE = 0.8;
/** Relaxation rounds of 100 sweeps each before a start line counts as not drivable. */
const START_ROUNDS = 150;
/** Distances that the start line keeps from the offset limits, tried in this order, m. */
const START_INSETS = [0.05, 0.005, 0.0005];

/** Offset limits of a problem and its start line inside them. Throws if no drivable start line is found. */
function prepareStart(
  grid: TrackGrid,
  dyn: Dynamics,
  options: MinTimeOptions,
  model: LapModel,
  offsets: Float64Array,
  lower: Float64Array,
  upper: Float64Array,
): void {
  const frozen = options.frozen ?? null;
  offsetBounds(grid, dyn, null, options, lower, upper);
  // The start line keeps a distance from the limits. Where a given line touches the
  // inside edge of a tight corner, that distance flattens the line along the edge
  // and can make it too tight to steer; a smaller distance is then tried.
  for (const distance of START_INSETS) {
    offsets.fill(0);
    if (options.initialOffsets) offsets.set(options.initialOffsets);
    for (let i = 0; i < grid.count; i++) {
      if (frozen?.[i]) continue;
      const inset = Math.min(distance, 0.25 * (upper[i]! - lower[i]!));
      offsets[i] = Math.min(upper[i]! - inset, Math.max(lower[i]! + inset, offsets[i]!));
    }
    try {
      relaxStartLine(model, dyn, offsets, lower, upper, frozen, distance);
      return;
    } catch (error) {
      if (distance === START_INSETS[START_INSETS.length - 1]) throw error;
    }
  }
}

/** True if the limits of a problem hold a drivable start line: no sideways step, no turn below the turning radius. */
export function hasDrivableStart(grid: TrackGrid, dyn: Dynamics, options: MinTimeOptions): boolean {
  const n = grid.count;
  try {
    prepareStart(grid, dyn, options, new LapModel(grid, dyn), new Float64Array(n), new Float64Array(n), new Float64Array(n));
    return true;
  } catch {
    return false;
  }
}

const W = 5; // intermediate variables per segment: q_i, q_j, length, kappa_i, kappa_j

const Z = 6; // local unknowns per segment: n_{i-1}, n_i, n_j, n_{j+1}, q_i, q_j
const Q_MIN = 1;
const BOUNDARY_FRACTION = 0.995;
/**
 * First diagonal shift tried when the Newton matrix is not positive definite,
 * relative to each diagonal entry. The shift grows tenfold per attempt and
 * falls tenfold after every accepted step. It must stay this small: a larger
 * shift stiffens the long-wave motion of the path, more on a finer mesh, and
 * the solver then stops at a line near its starting line.
 */
const SHIFT_START = 1e-10;
const DUAL_WINDOW = 1e6;
/** A barrier stage ends when the Newton decrement is below this share of the stage gap. */
const CENTERING = 0.01;

export function solveMinTime(
  grid: TrackGrid,
  dyn: Dynamics,
  options: MinTimeOptions = {},
): MinTimeResult {
  const n = grid.count;
  const regularizer = (options.curvatureRateWeight ?? DEFAULT_CURVATURE_RATE_WEIGHT) / grid.stepM;
  const weight = options.segmentWeight ?? null;
  const dragScale = options.dragScale ?? null;
  const speedLimit = options.speedLimit ?? null;
  const model = new LapModel(grid, dyn, { dragScale, speedLimit });
  const qMax = Float64Array.from({ length: n }, (_, i) => Math.min(dyn.qMax, speedLimit?.[i] ?? Infinity));
  const power = dyn.powerPerMass < Infinity;
  const p = dyn.ellipseP;
  const frozen = options.frozen ?? null;

  const offsets = new Float64Array(n);
  const lower = new Float64Array(n), upper = new Float64Array(n);
  prepareStart(grid, dyn, options, model, offsets, lower, upper);

  // Folded station order turns the cyclic band into a plain band.
  const half = Math.ceil(n / 2);
  const fold = new Int32Array(n);
  for (let i = 0; i < n; i++) fold[i] = i < half ? 2 * i : 2 * (n - 1 - i) + 1;
  const matrix = new BandMatrix(2 * n, 13);

  const q = new Float64Array(n);
  const slackA = new Float64Array(n), slackB = new Float64Array(n), slackP = new Float64Array(n);
  const dualA = new Float64Array(n), dualB = new Float64Array(n), dualP = new Float64Array(n);
  const gradA = new Float64Array(W * n), gradB = new Float64Array(W * n), gradP = new Float64Array(W * n);
  // Turning limit: 1 - (kappa_i / kappaMax)^2 > 0 at every station.
  const turnLimit = Number.isFinite(dyn.kappaMax);
  const turnScale = turnLimit ? 1 / (dyn.kappaMax * dyn.kappaMax) : 0;
  const slackK = new Float64Array(n), dualK = new Float64Array(n), gradK = new Float64Array(n);
  const savedSlackK = new Float64Array(n), changeK = new Float64Array(n);
  const rhs = new Float64Array(2 * n), diagonal = new Float64Array(2 * n);
  const stepN = new Float64Array(n), stepQ = new Float64Array(n);
  const trialN = new Float64Array(n), trialQ = new Float64Array(n);
  const savedSlackA = new Float64Array(n), savedSlackB = new Float64Array(n), savedSlackP = new Float64Array(n);
  const changeA = new Float64Array(n), changeB = new Float64Array(n), changeP = new Float64Array(n);
  const assembled = new Float64Array(matrix.lower.length), negativeGradient = new Float64Array(2 * n);

  const psi = (x: number): number => p === 2 ? x * x : Math.abs(x) ** p;
  const psi1 = (x: number): number => p === 2 ? 2 * x : p * Math.abs(x) ** (p - 1) * (x < 0 ? -1 : 1);
  const psi2 = (x: number): number => p === 2 ? 2 : p * (p - 1) * Math.max(Math.abs(x), 1e-4) ** (p - 2);

  /**
   * Constraint slacks and objective for (values, speeds) on the geometry that
   * `model.setPath` last computed. Returns the barrier function, or Infinity
   * if any constraint or bound is not strictly satisfied.
   */
  let objectiveTime = Infinity;
  const barrierValue = (values: Float64Array, speeds: Float64Array, barrier: number): number => {
    const { length, kappa } = model;
    let time = 0;
    let logs = 0;
    let rough = 0;
    for (let i = 0; i < n; i++) {
      const j = i + 1 === n ? 0 : i + 1;
      const qi = speeds[i]!, qj = speeds[j]!;
      if (!(qi > Q_MIN) || !(qi < qMax[i]!)) return Infinity;
      if (!frozen?.[i]) {
        const low = values[i]! - lower[i]!, high = upper[i]! - values[i]!;
        if (!(low > 0) || !(high > 0)) return Infinity;
        logs += Math.log(low) + Math.log(high);
      }
      logs += Math.log(qi - Q_MIN) + Math.log(qMax[i]! - qi);
      const l = length[i]!;
      const mean = 0.5 * (qi + qj);
      const load = 1 + dyn.downforce * mean;
      const drag = dragScale === null ? dyn.drag : dyn.drag * dragScale[i]!;
      const t = (qj - qi) / (2 * l) + drag * mean;
      const phi = psi(t / ((t >= 0 ? dyn.axPlus : dyn.axMinus) * load));
      const ui = qi * kappa[i]! / (dyn.ay * (1 + dyn.downforce * qi));
      const uj = qj * kappa[j]! / (dyn.ay * (1 + dyn.downforce * qj));
      const a = 1 - phi - psi(ui);
      const b = 1 - phi - psi(uj);
      if (!(a > 0) || !(b > 0)) return Infinity;
      slackA[i] = a; slackB[i] = b;
      logs += Math.log(a) + Math.log(b);
      if (power) {
        const c = (dyn.powerPerMass / Math.sqrt(mean) - t) / dyn.axPlus;
        if (!(c > 0)) return Infinity;
        slackP[i] = c;
        logs += Math.log(c);
      }
      if (turnLimit) {
        const c = 1 - kappa[i]! * kappa[i]! * turnScale;
        if (!(c > 0)) return Infinity;
        slackK[i] = c;
        logs += Math.log(c);
      }
      const term = 2 * l / (Math.sqrt(qi) + Math.sqrt(qj));
      time += weight === null ? term : weight[i]! * term;
      const jump = kappa[j]! - kappa[i]!;
      rough += jump * jump;
    }
    objectiveTime = time;
    return time + regularizer * rough - barrier * logs;
  };

  // Strictly feasible start: the model's own speed profile, scaled down.
  const constraintCount = (power ? 3 : 2) * n + (turnLimit ? n : 0) + 4 * n;
  let barrier = options.initialBarrier ?? 1e-2;
  if (!model.setPath(offsets) || !model.solveSpeed()) throw new Error("initial path is not drivable");
  let merit = Infinity;
  for (let scale = 0.9; scale > 1e-3; scale *= 0.85) {
    for (let i = 0; i < n; i++) q[i] = Math.max(1.5 * Q_MIN, Math.min(0.98 * qMax[i]!, scale * model.q[i]!));
    merit = barrierValue(offsets, q, barrier);
    if (Number.isFinite(merit)) break;
  }
  if (!Number.isFinite(merit)) throw new Error("no strictly feasible starting speed profile");
  for (let i = 0; i < n; i++) {
    dualA[i] = barrier / slackA[i]!;
    dualB[i] = barrier / slackB[i]!;
    dualP[i] = power ? barrier / slackP[i]! : 0;
    dualK[i] = turnLimit ? barrier / slackK[i]! : 0;
  }
  const dualNLow = new Float64Array(n), dualNHigh = new Float64Array(n);
  const dualQLow = new Float64Array(n), dualQHigh = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    dualNLow[i] = barrier / Math.max(offsets[i]! - lower[i]!, 1e-12);
    dualNHigh[i] = barrier / Math.max(upper[i]! - offsets[i]!, 1e-12);
    dualQLow[i] = barrier / (q[i]! - Q_MIN);
    dualQHigh[i] = barrier / (qMax[i]! - q[i]!);
  }

  const finalBarrier = options.finalBarrier ?? 1e-9;
  const maxIterations = options.maxIterations ?? 400;
  let iterations = 0;
  let converged = false;
  let shift = 0;
  let lastStep = 0;
  let stageIterations = 0;
  const gw = new Float64Array(W), hw = new Float64Array(W * W);
  const cw = new Float64Array(W), tw = new Float64Array(W), rw = new Float64Array(W), meanW = [0.5, 0.5, 0, 0, 0];
  const jac = new Float64Array(W * Z), product = new Float64Array(W * Z), local = new Float64Array(Z * Z);
  const localGradient = new Float64Array(Z);
  const index = new Int32Array(Z);

  for (; iterations < maxIterations; iterations++) {
    // ---- Assemble the condensed primal-dual Newton system. ----
    const { length, kappa, kappaPrev, kappaSelf, kappaNext, lengthSelf, lengthNext } = model;
    matrix.lower.fill(0);
    rhs.fill(0);
    for (let i = 0; i < n; i++) {
      const j = i + 1 === n ? 0 : i + 1;
      const before = i === 0 ? n - 1 : i - 1;
      const after = j + 1 === n ? 0 : j + 1;
      const qi = q[i]!, qj = q[j]!, l = length[i]!, ki = kappa[i]!, kj = kappa[j]!;
      const wgt = weight === null ? 1 : weight[i]!;
      const drag = dragScale === null ? dyn.drag : dyn.drag * dragScale[i]!;
      gw.fill(0); hw.fill(0);
      const addH = (a: number, b: number, value: number): void => {
        hw[a * W + b] = hw[a * W + b]! + value;
        if (a !== b) hw[b * W + a] = hw[b * W + a]! + value;
      };
      const addOuter = (vector: Float64Array, scale: number): void => {
        for (let a = 0; a < W; a++) {
          if (vector[a] === 0) continue;
          for (let b = 0; b < W; b++) hw[a * W + b] = hw[a * W + b]! + scale * vector[a]! * vector[b]!;
        }
      };
      // Segment time.
      const vi = Math.sqrt(qi), vj = Math.sqrt(qj), sum = vi + vj;
      gw[0] = -wgt * l / (sum * sum * vi);
      gw[1] = -wgt * l / (sum * sum * vj);
      gw[2] = wgt * 2 / sum;
      addH(0, 0, wgt * (l / (sum * sum * sum * qi) + l / (2 * sum * sum * qi * vi)));
      addH(1, 1, wgt * (l / (sum * sum * sum * qj) + l / (2 * sum * sum * qj * vj)));
      addH(0, 1, wgt * l / (sum * sum * sum * vi * vj));
      addH(0, 2, -wgt / (sum * sum * vi));
      addH(1, 2, -wgt / (sum * sum * vj));
      // Curvature-rate regularizer.
      const jump = kj - ki;
      gw[3] = -2 * regularizer * jump;
      gw[4] = 2 * regularizer * jump;
      addH(3, 3, 2 * regularizer); addH(4, 4, 2 * regularizer); addH(3, 4, -2 * regularizer);
      let tension = gw[2]!;

      // Longitudinal tire demand shared by both ellipse constraints.
      const mean = 0.5 * (qi + qj);
      const load = 1 + dyn.downforce * mean;
      const t = (qj - qi) / (2 * l) + drag * mean;
      const limit = (t >= 0 ? dyn.axPlus : dyn.axMinus) * load;
      const r = t / limit;
      tw[0] = -1 / (2 * l) + 0.5 * drag; tw[1] = 1 / (2 * l) + 0.5 * drag;
      tw[2] = -(qj - qi) / (2 * l * l); tw[3] = 0; tw[4] = 0;
      const loadSlope = t * dyn.downforce / (limit * load);
      for (let a = 0; a < W; a++) rw[a] = tw[a]! / limit - loadSlope * meanW[a]!;
      const phi1 = psi1(r), phi2 = psi2(r);
      const addLongitudinal = (scaleHessian: number): void => {
        // scaleHessian * Hessian of psi(r).
        addOuter(rw, scaleHessian * phi2);
        const s = scaleHessian * phi1;
        addH(0, 2, s * (1 / (2 * l * l)) / limit);
        addH(1, 2, s * (-1 / (2 * l * l)) / limit);
        addH(2, 2, s * ((qj - qi) / (l * l * l)) / limit);
        const cross = -s * dyn.downforce / (limit * load);
        for (let a = 0; a < W; a++) {
          for (let b = 0; b < W; b++) {
            hw[a * W + b] = hw[a * W + b]! + (cross * (tw[a]! * meanW[b]! + meanW[a]! * tw[b]!));
          }
        }
        const square = s * 2 * t * dyn.downforce * dyn.downforce / (limit * load * load);
        addH(0, 0, 0.25 * square); addH(1, 1, 0.25 * square); addH(0, 1, 0.25 * square);
      };
      const addEllipse = (
        end: 0 | 1, slack: number, dual: number, store: Float64Array,
      ): void => {
        const qe = end === 0 ? qi : qj, ke = end === 0 ? ki : kj;
        const qIndex = end, kIndex = 3 + end;
        const loadE = 1 + dyn.downforce * qe;
        const u = qe * ke / (dyn.ay * loadE);
        const uq = ke / (dyn.ay * loadE * loadE), uk = qe / (dyn.ay * loadE);
        const chi1 = psi1(u), chi2 = psi2(u);
        for (let a = 0; a < W; a++) cw[a] = phi1 * rw[a]!;
        cw[qIndex] = cw[qIndex]! + chi1 * uq;
        cw[kIndex] = cw[kIndex]! + chi1 * uk;
        store.set(cw, W * i);
        const centrality = barrier / slack;
        for (let a = 0; a < W; a++) gw[a] = gw[a]! + centrality * cw[a]!;
        tension += dual * cw[2]!;
        addOuter(cw, dual / slack);
        addLongitudinal(dual);
        addH(qIndex, qIndex, dual * (chi2 * uq * uq + chi1 * -2 * dyn.downforce * ke / (dyn.ay * loadE ** 3)));
        addH(kIndex, kIndex, dual * chi2 * uk * uk);
        addH(qIndex, kIndex, dual * (chi2 * uq * uk + chi1 / (dyn.ay * loadE * loadE)));
      };
      addEllipse(0, slackA[i]!, dualA[i]!, gradA);
      addEllipse(1, slackB[i]!, dualB[i]!, gradB);
      if (power) {
        const root = Math.sqrt(mean);
        const engine = dyn.powerPerMass / root;
        for (let a = 0; a < W; a++) cw[a] = (tw[a]! + 0.5 * engine / mean * meanW[a]!) / dyn.axPlus;
        gradP.set(cw, W * i);
        const dual = dualP[i]!, slack = slackP[i]!;
        const centrality = barrier / slack;
        for (let a = 0; a < W; a++) gw[a] = gw[a]! + centrality * cw[a]!;
        tension += dual * cw[2]!;
        addOuter(cw, dual / slack);
        const s = dual / dyn.axPlus;
        addH(0, 2, s / (2 * l * l)); addH(1, 2, -s / (2 * l * l)); addH(2, 2, s * (qj - qi) / (l * l * l));
        const curve = -s * 0.75 * engine / (mean * mean) * 0.25;
        addH(0, 0, curve); addH(1, 1, curve); addH(0, 1, curve);
      }
      if (turnLimit) {
        // Negative gradient of the slack with respect to kappa_i; its second derivative is constant.
        const slope = 2 * ki * turnScale, dual = dualK[i]!, slack = slackK[i]!;
        gradK[i] = slope;
        gw[3] = gw[3]! + barrier / slack * slope;
        addH(3, 3, dual / slack * slope * slope + dual * 2 * turnScale);
      }

      // Map the segment model to the local unknowns.
      jac.fill(0);
      jac[0 * Z + 4] = 1;
      jac[1 * Z + 5] = 1;
      jac[2 * Z + 1] = lengthSelf[i]!; jac[2 * Z + 2] = lengthNext[i]!;
      jac[3 * Z + 0] = kappaPrev[i]!; jac[3 * Z + 1] = kappaSelf[i]!; jac[3 * Z + 2] = kappaNext[i]!;
      jac[4 * Z + 1] = kappaPrev[j]!; jac[4 * Z + 2] = kappaSelf[j]!; jac[4 * Z + 3] = kappaNext[j]!;
      const stations = [before, i, j, after];
      for (let k = 0; k < 4; k++) {
        if (frozen?.[stations[k]!]) for (let a = 0; a < W; a++) jac[a * Z + k] = 0;
      }
      for (let a = 0; a < W; a++) {
        for (let c = 0; c < Z; c++) {
          let value = 0;
          for (let b = 0; b < W; b++) value += hw[a * W + b]! * jac[b * Z + c]!;
          product[a * Z + c] = value;
        }
      }
      for (let c = 0; c < Z; c++) {
        let gradient = 0;
        for (let a = 0; a < W; a++) gradient += jac[a * Z + c]! * gw[a]!;
        localGradient[c] = gradient;
        for (let d = c; d < Z; d++) {
          let value = 0;
          for (let a = 0; a < W; a++) value += jac[a * Z + c]! * product[a * Z + d]!;
          local[c * Z + d] = value;
        }
      }
      // Path tension: second derivative of the segment length in the offsets.
      if (tension > 0 && !frozen?.[i] && !frozen?.[j]) {
        const stiffness = tension / l;
        local[1 * Z + 1] = local[1 * Z + 1]! + stiffness; local[2 * Z + 2] = local[2 * Z + 2]! + stiffness; local[1 * Z + 2] = local[1 * Z + 2]! - stiffness;
      }
      index[0] = 2 * fold[before]!; index[1] = 2 * fold[i]!; index[2] = 2 * fold[j]!;
      index[3] = 2 * fold[after]!; index[4] = 2 * fold[i]! + 1; index[5] = 2 * fold[j]! + 1;
      for (let c = 0; c < Z; c++) {
        rhs[index[c]!] = rhs[index[c]!]! - localGradient[c]!;
        for (let d = c; d < Z; d++) {
          if (local[c * Z + d] !== 0) matrix.add(index[c]!, index[d]!, local[c * Z + d]!);
        }
      }
    }
    // Bounds and frozen stations.
    for (let i = 0; i < n; i++) {
      const row = 2 * fold[i]!;
      if (frozen?.[i]) {
        matrix.add(row, row, 1);
        rhs[row] = 0;
      } else {
        const low = offsets[i]! - lower[i]!, high = upper[i]! - offsets[i]!;
        matrix.add(row, row, dualNLow[i]! / low + dualNHigh[i]! / high);
        rhs[row] = rhs[row]! + (barrier / low - barrier / high);
      }
      const low = q[i]! - Q_MIN, high = qMax[i]! - q[i]!;
      matrix.add(row + 1, row + 1, dualQLow[i]! / low + dualQHigh[i]! / high);
      rhs[row + 1] = rhs[row + 1]! + (barrier / low - barrier / high);
    }
    for (let k = 0; k < 2 * n; k++) diagonal[k] = matrix.lower[k * 14]!;

    // ---- Factor with a diagonal shift when the model is not convex. ----
    assembled.set(matrix.lower);
    negativeGradient.set(rhs);
    let decrement = 0;
    let solved = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      if (attempt > 0) matrix.lower.set(assembled);
      if (shift > 0) {
        for (let k = 0; k < 2 * n; k++) matrix.lower[k * 14] = matrix.lower[k * 14]! + (shift * (Math.abs(diagonal[k]!) + 1e-12));
      }
      if (matrix.factor()) {
        rhs.set(negativeGradient);
        matrix.solve(rhs);
        decrement = 0;
        for (let k = 0; k < 2 * n; k++) decrement += negativeGradient[k]! * rhs[k]!;
        if (decrement > 0) { solved = true; break; }
      }
      shift = shift === 0 ? SHIFT_START : shift * 10;
    }
    if (!solved) break;
    for (let i = 0; i < n; i++) {
      stepN[i] = rhs[2 * fold[i]!]!;
      stepQ[i] = rhs[2 * fold[i]! + 1]!;
    }

    // Directional derivative of every constraint at the linearization point.
    for (let i = 0; i < n; i++) {
      const j = i + 1 === n ? 0 : i + 1;
      const before = i === 0 ? n - 1 : i - 1;
      const after = j + 1 === n ? 0 : j + 1;
      const dLength = lengthSelf[i]! * stepN[i]! + lengthNext[i]! * stepN[j]!;
      const dKi = kappaPrev[i]! * stepN[before]! + kappaSelf[i]! * stepN[i]! + kappaNext[i]! * stepN[j]!;
      const dKj = kappaPrev[j]! * stepN[i]! + kappaSelf[j]! * stepN[j]! + kappaNext[j]! * stepN[after]!;
      const base = W * i;
      changeA[i] = gradA[base]! * stepQ[i]! + gradA[base + 1]! * stepQ[j]! + gradA[base + 2]! * dLength +
        gradA[base + 3]! * dKi + gradA[base + 4]! * dKj;
      changeB[i] = gradB[base]! * stepQ[i]! + gradB[base + 1]! * stepQ[j]! + gradB[base + 2]! * dLength +
        gradB[base + 3]! * dKi + gradB[base + 4]! * dKj;
      if (power) {
        changeP[i] = gradP[base]! * stepQ[i]! + gradP[base + 1]! * stepQ[j]! + gradP[base + 2]! * dLength;
      }
      if (turnLimit) changeK[i] = gradK[i]! * dKi;
    }

    // ---- Barrier stage control. ----
    const stageGap = CENTERING * barrier * constraintCount;
    if (0.5 * decrement <= stageGap && (lastStep >= 0.9 || 0.5 * decrement <= 0.1 * stageGap || stageIterations >= 12)) {
      if (barrier <= finalBarrier) { converged = true; break; }
      barrier = Math.max(finalBarrier, 0.2 * barrier);
      merit = barrierValue(offsets, q, barrier);
      lastStep = 1;
      stageIterations = 0;
      continue;
    }

    // ---- Line search on the barrier function inside the feasible set. ----
    let step = 1;
    for (let i = 0; i < n; i++) {
      if (!frozen?.[i]) {
        if (stepN[i]! < 0) step = Math.min(step, BOUNDARY_FRACTION * (offsets[i]! - lower[i]!) / -stepN[i]!);
        if (stepN[i]! > 0) step = Math.min(step, BOUNDARY_FRACTION * (upper[i]! - offsets[i]!) / stepN[i]!);
      }
      if (stepQ[i]! < 0) step = Math.min(step, BOUNDARY_FRACTION * (q[i]! - Q_MIN) / -stepQ[i]!);
      if (stepQ[i]! > 0) step = Math.min(step, BOUNDARY_FRACTION * (qMax[i]! - q[i]!) / stepQ[i]!);
    }
    savedSlackA.set(slackA); savedSlackB.set(slackB); savedSlackP.set(slackP); savedSlackK.set(slackK);
    let accepted = false;
    for (let search = 0; search < 40; search++) {
      for (let i = 0; i < n; i++) {
        trialN[i] = offsets[i]! + step * stepN[i]!;
        trialQ[i] = q[i]! + step * stepQ[i]!;
      }
      const candidate = model.setPath(trialN) ? barrierValue(trialN, trialQ, barrier) : Infinity;
      if (candidate <= merit - 1e-4 * step * decrement) {
        merit = candidate;
        accepted = true;
        break;
      }
      step *= 0.5;
    }
    if (!accepted) {
      // Restore the state of the current iterate and make the model stiffer.
      model.setPath(offsets);
      slackA.set(savedSlackA); slackB.set(savedSlackB); slackP.set(savedSlackP); slackK.set(savedSlackK);
      shift = shift === 0 ? SHIFT_START : shift * 100;
      if (shift > 1e8) break;
      continue;
    }
    lastStep = step;
    stageIterations++;
    shift = shift < 10 * SHIFT_START ? 0 : 0.1 * shift;

    // ---- Dual update from the linearized complementarity conditions. ----
    const updateDual = (
      dual: Float64Array, oldSlack: Float64Array, newSlack: Float64Array, change: Float64Array,
    ): void => {
      for (let i = 0; i < n; i++) {
        const direction = barrier / oldSlack[i]! - dual[i]! + dual[i]! / oldSlack[i]! * change[i]!;
        const centre = barrier / newSlack[i]!;
        dual[i] = Math.min(DUAL_WINDOW * centre, Math.max(centre / DUAL_WINDOW, dual[i]! + step * direction));
      }
    };
    updateDual(dualA, savedSlackA, slackA, changeA);
    updateDual(dualB, savedSlackB, slackB, changeB);
    if (power) updateDual(dualP, savedSlackP, slackP, changeP);
    if (turnLimit) updateDual(dualK, savedSlackK, slackK, changeK);
    const updateBoundDual = (dual: Float64Array, oldSlack: number, newSlack: number, move: number, i: number): void => {
      const direction = barrier / oldSlack - dual[i]! - dual[i]! / oldSlack * move;
      const centre = barrier / newSlack;
      dual[i] = Math.min(DUAL_WINDOW * centre, Math.max(centre / DUAL_WINDOW, dual[i]! + step * direction));
    };
    for (let i = 0; i < n; i++) {
      if (!frozen?.[i]) {
        updateBoundDual(dualNLow, offsets[i]! - lower[i]!, trialN[i]! - lower[i]!, stepN[i]!, i);
        updateBoundDual(dualNHigh, upper[i]! - offsets[i]!, upper[i]! - trialN[i]!, -stepN[i]!, i);
      }
      updateBoundDual(dualQLow, q[i]! - Q_MIN, trialQ[i]! - Q_MIN, stepQ[i]!, i);
      updateBoundDual(dualQHigh, qMax[i]! - q[i]!, qMax[i]! - trialQ[i]!, -stepQ[i]!, i);
    }

    offsets.set(trialN);
    q.set(trialQ);
    if (options.onIteration?.({
      iteration: iterations + 1, barrier, lapTime: objectiveTime, offsets,
    }) === false) { iterations++; break; }
  }
  model.setPath(offsets);
  barrierValue(offsets, q, barrier);
  return {
    offsets,
    speedSquared: q,
    lapTime: objectiveTime,
    iterations,
    converged,
    lower,
    upper,
    model,
  };
}
