/**
 * Path geometry and maximum-speed profile on a station grid.
 *
 * The path is the reference line displaced by one lateral offset per station.
 * `setPath` computes segment lengths, node curvature, and their derivatives
 * with respect to the offsets. `solveSpeed` computes the greatest speed
 * profile that satisfies the lateral caps and the forward traction and
 * backward braking relations (implicit midpoint, periodic).
 */
import { GRAVITY, type VehicleSettings } from "@/model/contracts";
import type { TrackGrid } from "@/solver/track-grid";

export interface Dynamics {
  axPlus: number;
  axMinus: number;
  ay: number;
  ellipseP: number;
  /** Drag acceleration per unit squared speed. */
  drag: number;
  /** Downforce load gain per unit squared speed. */
  downforce: number;
  qMax: number;
  /** Engine power per unit mass in W/kg; Infinity disables the limit. */
  powerPerMass: number;
  halfLength: number;
  halfWidth: number;
  /** Largest path curvature that the car can steer, 1/m. */
  kappaMax: number;
}

/**
 * Largest change of the lateral offset between two stations, per metre of
 * station spacing (60 degrees to the reference line). Beyond it the
 * three-point curvature no longer describes the path between the stations: it
 * reads a sideways step as an almost straight line.
 */
export const MAX_OFFSET_SLOPE = 1.75;

export function dynamicsFromVehicle(vehicle: VehicleSettings): Dynamics {
  return {
    axPlus: vehicle.axPlus0,
    axMinus: vehicle.axMinus0,
    ay: vehicle.ay0,
    ellipseP: vehicle.ellipseP,
    drag: vehicle.airDensity * vehicle.dragAreaM2 / (2 * vehicle.massKg),
    downforce: vehicle.airDensity * vehicle.downforceAreaM2 / (2 * vehicle.massKg * GRAVITY),
    qMax: vehicle.vMaxMps ** 2,
    powerPerMass: vehicle.powerKw == null ? Infinity : 1000 * vehicle.powerKw / vehicle.massKg,
    halfLength: vehicle.lengthM / 2 + vehicle.safetyMarginM,
    halfWidth: vehicle.widthM / 2 + vehicle.safetyMarginM,
    // Without a set limit the turning radius is one car length: no car turns tighter,
    // and a point mass without this limit can pivot on the spot at low speed.
    kappaMax: vehicle.kappaMax ?? 1 / vehicle.lengthM,
  };
}

// Scalar outputs of the acceleration functions (derivatives w.r.t. q and kappa).
let dq = 0;
let dk = 0;

function tireRemainder(dyn: Dynamics, q: number, kappa: number): number {
  // Returns rho; sets dq, dk to its derivatives.
  const load = 1 + dyn.downforce * q;
  const kAbs = Math.abs(kappa);
  const u = q * kAbs / (dyn.ay * load);
  if (!(u < 1)) { dq = 0; dk = 0; return 0; }
  let rho: number;
  let rhoU: number;
  if (dyn.ellipseP === 2) {
    rho = Math.sqrt(1 - u * u);
    rhoU = -u / Math.max(rho, 1e-12);
  } else {
    const up = u ** dyn.ellipseP;
    rho = (1 - up) ** (1 / dyn.ellipseP);
    rhoU = u > 0 ? -(up / u) / Math.max(rho, 1e-12) ** (dyn.ellipseP - 1) : 0;
  }
  dq = rhoU * kAbs / (dyn.ay * load * load);
  dk = rhoU * (kappa < 0 ? -1 : 1) * q / (dyn.ay * load);
  return rho;
}

/** Net forward acceleration at squared speed q; sets dq, dk. */
function netAcceleration(dyn: Dynamics, q: number, kappa: number, drag: number): number {
  const rho = tireRemainder(dyn, q, kappa);
  const load = 1 + dyn.downforce * q;
  const traction = dyn.axPlus * load * rho;
  if (dyn.powerPerMass < Infinity && q > 0) {
    const speed = Math.sqrt(q);
    const engine = dyn.powerPerMass / speed;
    if (engine < traction) {
      dq = -0.5 * engine / q - drag;
      dk = 0;
      return engine - drag * q;
    }
  }
  const rhoQ = dq;
  dq = dyn.axPlus * (dyn.downforce * rho + load * rhoQ) - drag;
  dk = dyn.axPlus * load * dk;
  return traction - drag * q;
}

/** Net braking deceleration at squared speed q; sets dq, dk. */
function netBraking(dyn: Dynamics, q: number, kappa: number, drag: number): number {
  const rho = tireRemainder(dyn, q, kappa);
  const load = 1 + dyn.downforce * q;
  const rhoQ = dq;
  dq = dyn.axMinus * (dyn.downforce * rho + load * rhoQ) + drag;
  dk = dyn.axMinus * load * dk;
  return dyn.axMinus * load * rho + drag * q;
}

type Rate = (dyn: Dynamics, q: number, kappa: number, drag: number) => number;

/**
 * Largest end value x <= cap with x <= start + 2 l rate((start + x) / 2).
 * The implicit midpoint relation is monotone in x, so a guarded Newton
 * iteration inside the bracket [0, cap] finds the unique root.
 */
function reach(
  rate: Rate, dyn: Dynamics, start: number, cap: number, length: number, kappa: number,
  drag: number,
): number {
  let residual = start + 2 * length * rate(dyn, 0.5 * (start + cap), kappa, drag) - cap;
  if (residual >= 0) return cap;
  let low = 0;
  let high = cap;
  let x = cap;
  for (let iteration = 0; iteration < 60; iteration++) {
    // d residual / dx = length * dq - 1 < 0.
    let next = x + residual / (1 - length * dq);
    if (!(next > low && next < high)) next = 0.5 * (low + high);
    x = next;
    residual = start + 2 * length * rate(dyn, 0.5 * (start + x), kappa, drag) - x;
    if (residual >= 0) low = x; else high = x;
    if (Math.abs(residual) <= 1e-13 * (1 + x) || high - low <= 1e-14 * (1 + high)) break;
  }
  return residual >= 0 || Math.abs(residual) <= 1e-10 * (1 + x) ? x : low;
}

export interface LapModelOptions {
  /** Optional drag multiplier of each segment (default 1). */
  dragScale?: Float64Array | null;
  /** Optional upper bound on the squared speed at each station. */
  speedLimit?: ArrayLike<number> | null;
}

export class LapModel {
  readonly grid: TrackGrid;
  readonly dyn: Dynamics;
  readonly count: number;
  readonly options: LapModelOptions;

  // Geometry of the last evaluated path.
  readonly px: Float64Array;
  readonly py: Float64Array;
  /** Length of segment i (station i to i + 1). */
  readonly length: Float64Array;
  /** Node curvature of the path. */
  readonly kappa: Float64Array;
  readonly cap: Float64Array;
  /** Squared speed at each station. */
  readonly q: Float64Array;
  lapTime = Infinity;

  /** d kappa_i / d offset of stations i - 1, i, i + 1. */
  readonly kappaPrev: Float64Array;
  readonly kappaSelf: Float64Array;
  readonly kappaNext: Float64Array;
  /** d length_i / d offset of stations i, i + 1. */
  readonly lengthSelf: Float64Array;
  readonly lengthNext: Float64Array;

  constructor(grid: TrackGrid, dyn: Dynamics, options: LapModelOptions = {}) {
    this.grid = grid;
    this.dyn = dyn;
    this.options = options;
    const n = this.count = grid.count;
    const real = (): Float64Array => new Float64Array(n);
    this.px = real(); this.py = real(); this.length = real(); this.kappa = real();
    this.cap = real(); this.q = real();
    this.kappaPrev = real(); this.kappaSelf = real(); this.kappaNext = real();
    this.lengthSelf = real(); this.lengthNext = real();
  }

  /** Path geometry, partial derivatives, and pointwise speed caps. */
  setPath(offsets: ArrayLike<number>): boolean {
    const { grid, dyn, count: n, px, py } = this;
    for (let i = 0; i < n; i++) {
      px[i] = grid.x[i]! - offsets[i]! * grid.ty[i]!;
      py[i] = grid.y[i]! + offsets[i]! * grid.tx[i]!;
    }
    let regular = true;
    for (let i = 0; i < n; i++) {
      const next = i + 1 === n ? 0 : i + 1;
      const bx = px[next]! - px[i]!, by = py[next]! - py[i]!;
      const length = Math.hypot(bx, by);
      this.length[i] = length;
      // Left normal of station k is (-ty, tx).
      this.lengthSelf[i] = -(bx * -grid.ty[i]! + by * grid.tx[i]!) / length;
      this.lengthNext[i] = (bx * -grid.ty[next]! + by * grid.tx[next]!) / length;
      // Forward progress along the reference tangent must stay positive.
      if (!(bx * grid.tx[i]! + by * grid.ty[i]! > 0.05 * grid.stepM)) regular = false;
      if (Math.abs(offsets[next]! - offsets[i]!) > MAX_OFFSET_SLOPE * grid.stepM) regular = false;
    }
    for (let i = 0; i < n; i++) {
      const prev = i === 0 ? n - 1 : i - 1;
      const next = i + 1 === n ? 0 : i + 1;
      const ax = px[i]! - px[prev]!, ay = py[i]! - py[prev]!;
      const bx = px[next]! - px[i]!, by = py[next]! - py[i]!;
      const cx = ax + bx, cy = ay + by;
      const lengthA = this.length[prev]!, lengthB = this.length[i]!, lengthC = Math.hypot(cx, cy);
      const cross = ax * by - ay * bx;
      const scale = 2 / (lengthA * lengthB * lengthC);
      const kappa = cross * scale;
      this.kappa[i] = kappa;
      // Gradients of kappa with respect to the three points.
      const g0x = scale * -by - kappa * (-ax / (lengthA * lengthA) - cx / (lengthC * lengthC));
      const g0y = scale * bx - kappa * (-ay / (lengthA * lengthA) - cy / (lengthC * lengthC));
      const g1x = scale * cy - kappa * (ax / (lengthA * lengthA) - bx / (lengthB * lengthB));
      const g1y = scale * -cx - kappa * (ay / (lengthA * lengthA) - by / (lengthB * lengthB));
      const g2x = scale * -ay - kappa * (bx / (lengthB * lengthB) + cx / (lengthC * lengthC));
      const g2y = scale * ax - kappa * (by / (lengthB * lengthB) + cy / (lengthC * lengthC));
      this.kappaPrev[i] = g0x * -grid.ty[prev]! + g0y * grid.tx[prev]!;
      this.kappaSelf[i] = g1x * -grid.ty[i]! + g1y * grid.tx[i]!;
      this.kappaNext[i] = g2x * -grid.ty[next]! + g2y * grid.tx[next]!;
      const denominator = Math.abs(kappa) - dyn.ay * dyn.downforce;
      this.cap[i] = Math.min(
        this.options.speedLimit?.[i] ?? dyn.qMax, dyn.qMax, denominator > 0 ? dyn.ay / denominator : Infinity,
      );
      if (Math.abs(kappa) > dyn.kappaMax) regular = false;
    }
    return regular;
  }

  /** Greatest speed profile that satisfies every cap and reach relation. */
  solveSpeed(): boolean {
    const { dyn, count: n, q, cap, length, kappa } = this;
    const dragScale = this.options.dragScale ?? null;
    let start = 0;
    for (let i = 0; i < n; i++) {
      q[i] = cap[i]!;
      if (cap[i]! < cap[start]!) start = i;
    }
    for (let sweep = 0; sweep < 64; sweep++) {
      let changed = false;
      for (let step = 0; step < n; step++) {
        const i = (start + step) % n;
        const next = i + 1 === n ? 0 : i + 1;
        const drag = dragScale === null ? dyn.drag : dyn.drag * dragScale[i]!;
        const value = reach(
          netAcceleration, dyn, q[i]!, q[next]!, length[i]!, 0.5 * (kappa[i]! + kappa[next]!), drag,
        );
        if (value < q[next]!) {
          if (q[next]! - value > 1e-12 * (1 + value)) changed = true;
          q[next] = value;
        }
      }
      for (let step = n - 1; step >= 0; step--) {
        const i = (start + step) % n;
        const next = i + 1 === n ? 0 : i + 1;
        const drag = dragScale === null ? dyn.drag : dyn.drag * dragScale[i]!;
        const value = reach(
          netBraking, dyn, q[next]!, q[i]!, length[i]!, 0.5 * (kappa[i]! + kappa[next]!), drag,
        );
        if (value < q[i]!) {
          if (q[i]! - value > 1e-12 * (1 + value)) changed = true;
          q[i] = value;
        }
      }
      if (!changed) return true;
    }
    return false;
  }

  /** Lap time of an offset path, or Infinity if the model cannot drive it. */
  evaluate(offsets: ArrayLike<number>): number {
    const n = this.count;
    this.lapTime = Infinity;
    if (!this.setPath(offsets) || !this.solveSpeed()) return Infinity;
    let time = 0;
    for (let i = 0; i < n; i++) {
      const next = i + 1 === n ? 0 : i + 1;
      if (!(this.q[i]! > 0)) return Infinity;
      time += 2 * this.length[i]! / (Math.sqrt(this.q[i]!) + Math.sqrt(this.q[next]!));
    }
    this.lapTime = time;
    return time;
  }

  /** Elapsed time at every station, from station 0; entry `count` is the lap time. */
  stationTimes(): Float64Array {
    const n = this.count;
    const times = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
      const next = i + 1 === n ? 0 : i + 1;
      times[i + 1] = times[i]! +
        2 * this.length[i]! / (Math.sqrt(this.q[i]!) + Math.sqrt(this.q[next]!));
    }
    return times;
  }
}
