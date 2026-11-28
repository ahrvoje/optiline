/** Closed (periodic) cubic spline through planar points, chord-length knots. */

export interface ClosedSpline {
  count: number;
  /** count + 1 knots; knot[count] is the total chord length. */
  knot: Float64Array;
  x: Float64Array;
  y: Float64Array;
  /** Second derivatives at the knots. */
  mx: Float64Array;
  my: Float64Array;
}

/** Solve the cyclic tridiagonal system of the periodic spline in place. */
function solvePeriodicMoments(h: Float64Array, rhs: Float64Array): Float64Array {
  const n = rhs.length;
  // Row j: h[j-1] M[j-1] + 2 (h[j-1] + h[j]) M[j] + h[j] M[j+1] = rhs[j].
  const diag = new Float64Array(n);
  const upper = new Float64Array(n);
  const lower = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    const previous = h[(j + n - 1) % n]!;
    lower[j] = previous;
    diag[j] = 2 * (previous + h[j]!);
    upper[j] = h[j]!;
  }
  // Sherman-Morrison: A = T + u v^T with the two corner entries.
  const gamma = -diag[0]!;
  const corner0 = lower[0]!;
  const cornerN = upper[n - 1]!;
  diag[0] = diag[0]! - gamma;
  diag[n - 1] = diag[n - 1]! - corner0 * cornerN / gamma;
  const u = new Float64Array(n);
  u[0] = gamma;
  u[n - 1] = cornerN;
  const y = rhs.slice();
  const work = new Float64Array(n);
  // Thomas factorization shared by both right-hand sides.
  const pivot = new Float64Array(n);
  pivot[0] = diag[0]!;
  for (let j = 1; j < n; j++) {
    work[j] = lower[j]! / pivot[j - 1]!;
    pivot[j] = diag[j]! - work[j]! * upper[j - 1]!;
  }
  for (const vector of [y, u]) {
    for (let j = 1; j < n; j++) vector[j] = vector[j]! - work[j]! * vector[j - 1]!;
    vector[n - 1] = vector[n - 1]! / pivot[n - 1]!;
    for (let j = n - 2; j >= 0; j--) {
      vector[j] = (vector[j]! - upper[j]! * vector[j + 1]!) / pivot[j]!;
    }
  }
  const factor = (y[0]! + corner0 * y[n - 1]! / gamma) /
    (1 + u[0]! + corner0 * u[n - 1]! / gamma);
  for (let j = 0; j < n; j++) y[j] = y[j]! - factor * u[j]!;
  return y;
}

export function fitClosedSpline(x: ArrayLike<number>, y: ArrayLike<number>): ClosedSpline {
  const count = x.length;
  if (count < 4 || y.length !== count) throw new RangeError("closed spline needs four points");
  const h = new Float64Array(count);
  const knot = new Float64Array(count + 1);
  for (let j = 0; j < count; j++) {
    const next = (j + 1) % count;
    h[j] = Math.hypot(x[next]! - x[j]!, y[next]! - y[j]!);
    if (!(h[j]! > 0)) throw new RangeError("closed spline points must be distinct");
    knot[j + 1] = knot[j]! + h[j]!;
  }
  const moments = (values: ArrayLike<number>): Float64Array => {
    const rhs = new Float64Array(count);
    for (let j = 0; j < count; j++) {
      const previous = (j + count - 1) % count;
      const next = (j + 1) % count;
      rhs[j] = 6 * ((values[next]! - values[j]!) / h[j]! -
        (values[j]! - values[previous]!) / h[previous]!);
    }
    return solvePeriodicMoments(h, rhs);
  };
  return {
    count,
    knot,
    x: Float64Array.from(x),
    y: Float64Array.from(y),
    mx: moments(x),
    my: moments(y),
  };
}

/** Position and first two parameter derivatives on one segment, local in [0, 1]. */
export function evaluateClosedSpline(
  spline: ClosedSpline,
  segment: number,
  local: number,
  out: Float64Array,
): void {
  const j = segment;
  const next = (j + 1) % spline.count;
  const h = spline.knot[j + 1]! - spline.knot[j]!;
  const a = 1 - local;
  const b = local;
  for (let axis = 0; axis < 2; axis++) {
    const values = axis === 0 ? spline.x : spline.y;
    const second = axis === 0 ? spline.mx : spline.my;
    const y0 = values[j]!, y1 = values[next]!, m0 = second[j]!, m1 = second[next]!;
    out[axis] = a * y0 + b * y1 + h * h / 6 * ((a * a * a - a) * m0 + (b * b * b - b) * m1);
    out[2 + axis] = (y1 - y0) / h + h / 6 * ((1 - 3 * a * a) * m0 + (3 * b * b - 1) * m1);
    out[4 + axis] = a * m0 + b * m1;
  }
}

export interface ArcSamples {
  count: number;
  lengthM: number;
  x: Float64Array;
  y: Float64Array;
  tx: Float64Array;
  ty: Float64Array;
  kappa: Float64Array;
  /** Fractional source-point index of each sample (segment + local). */
  sourceIndex: Float64Array;
}

const GAUSS_NODES = [0.1127016653792583, 0.5, 0.8872983346207417];
const GAUSS_WEIGHTS = [5 / 18, 8 / 18, 5 / 18];

/** Resample the spline at `count` stations that are uniform in arc length. */
export function resampleByArcLength(spline: ClosedSpline, count: number): ArcSamples {
  const segments = spline.count;
  const value = new Float64Array(6);
  const speedAt = (segment: number, local: number): number => {
    evaluateClosedSpline(spline, segment, local, value);
    return Math.hypot(value[2]!, value[3]!);
  };
  const partial = (segment: number, local: number): number => {
    const h = spline.knot[segment + 1]! - spline.knot[segment]!;
    let sum = 0;
    for (let k = 0; k < 3; k++) sum += GAUSS_WEIGHTS[k]! * speedAt(segment, local * GAUSS_NODES[k]!);
    return sum * local * h;
  };
  const prefix = new Float64Array(segments + 1);
  for (let j = 0; j < segments; j++) prefix[j + 1] = prefix[j]! + partial(j, 1);
  const lengthM = prefix[segments]!;
  const result: ArcSamples = {
    count,
    lengthM,
    x: new Float64Array(count),
    y: new Float64Array(count),
    tx: new Float64Array(count),
    ty: new Float64Array(count),
    kappa: new Float64Array(count),
    sourceIndex: new Float64Array(count),
  };
  let segment = 0;
  for (let i = 0; i < count; i++) {
    const target = lengthM * i / count;
    while (segment < segments - 1 && prefix[segment + 1]! <= target) segment++;
    const h = spline.knot[segment + 1]! - spline.knot[segment]!;
    const need = target - prefix[segment]!;
    let local = Math.min(1, Math.max(0, need / (prefix[segment + 1]! - prefix[segment]!)));
    for (let iteration = 0; iteration < 6; iteration++) {
      const error = partial(segment, local) - need;
      local = Math.min(1, Math.max(0, local - error / (h * speedAt(segment, local))));
      if (Math.abs(error) < 1e-12 * (1 + lengthM)) break;
    }
    evaluateClosedSpline(spline, segment, local, value);
    const metric = Math.hypot(value[2]!, value[3]!);
    result.x[i] = value[0]!;
    result.y[i] = value[1]!;
    result.tx[i] = value[2]! / metric;
    result.ty[i] = value[3]! / metric;
    result.kappa[i] = (value[2]! * value[5]! - value[3]! * value[4]!) / (metric * metric * metric);
    result.sourceIndex[i] = segment + local;
  }
  return result;
}
