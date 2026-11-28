/** Uniform arc-length station grid of a closed track reference line. */
import { fitClosedSpline, resampleByArcLength } from "@/solver/periodic-spline";

export interface TrackGrid {
  count: number;
  /** Reference arc length between adjacent stations. */
  stepM: number;
  lengthM: number;
  x: Float64Array;
  y: Float64Array;
  /** Unit tangent of the reference line. */
  tx: Float64Array;
  ty: Float64Array;
  /** Signed reference curvature, positive for a left turn. */
  kappa: Float64Array;
  /** Distance from the reference line to the left and right track edges. */
  left: Float64Array;
  right: Float64Array;
  /**
   * Distance from the reference line to the limit of the surface that the car may use: the track
   * edge plus the kerb allowance. The solver limits and the containment test use these; the
   * drawing uses the track edges.
   */
  limitLeft: Float64Array;
  limitRight: Float64Array;
}

/** Track reference points with per-point edge distances, in driving order. */
export interface TrackOutline {
  x: ArrayLike<number>;
  y: ArrayLike<number>;
  left: ArrayLike<number>;
  right: ArrayLike<number>;
  /** Width of usable kerb beyond each track edge, m (default 0). */
  kerbM?: number;
}

export function gridFromOutline(outline: TrackOutline, targetStepM: number): TrackGrid {
  const spline = fitClosedSpline(outline.x, outline.y);
  const coarse = resampleByArcLength(spline, 16);
  const count = Math.max(64, Math.round(coarse.lengthM / targetStepM));
  const samples = resampleByArcLength(spline, count);
  const left = new Float64Array(count);
  const right = new Float64Array(count);
  const sourceCount = outline.x.length;
  for (let i = 0; i < count; i++) {
    const position = samples.sourceIndex[i]!;
    const a = Math.floor(position) % sourceCount;
    const b = (a + 1) % sourceCount;
    const t = position - Math.floor(position);
    left[i] = (1 - t) * outline.left[a]! + t * outline.left[b]!;
    right[i] = (1 - t) * outline.right[a]! + t * outline.right[b]!;
  }
  return {
    count,
    stepM: samples.lengthM / count,
    lengthM: samples.lengthM,
    x: samples.x,
    y: samples.y,
    tx: samples.tx,
    ty: samples.ty,
    kappa: samples.kappa,
    left,
    right,
    limitLeft: left.map(value => value + (outline.kerbM ?? 0)),
    limitRight: right.map(value => value + (outline.kerbM ?? 0)),
  };
}
