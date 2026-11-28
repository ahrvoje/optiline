/** Solver view of any catalog track: PH lab tracks and sampled circuits. */
import type { CompiledTrackJson } from "@/model/contracts";
import { centerlineSpec, sampleLineFrames, type CurvatureLineSpec } from "@/renderer/ph-tessellate";
import { gridFromOutline, type TrackGrid, type TrackOutline } from "@/solver/track-grid";

/** Sample the analytic PH centerline of a compiled constant-width track. */
export function outlineFromCompiledTrack(track: CompiledTrackJson, sampleCount = 4096): TrackOutline {
  const frames = sampleLineFrames(centerlineSpec(track), sampleCount);
  return {
    x: Float64Array.from(frames, frame => frame.x),
    y: Float64Array.from(frames, frame => frame.y),
    left: new Float64Array(sampleCount).fill(track.source.leftWidthM),
    right: new Float64Array(sampleCount).fill(track.source.rightWidthM),
  };
}

export function trackOutline(track: CompiledTrackJson): TrackOutline {
  return track.outline ?? outlineFromCompiledTrack(track);
}

/** Station spacing: 1 m on short lab tracks, 2 m on full-size circuits. */
export function solverStepM(track: CompiledTrackJson): number {
  return track.lapLengthM < 2500 ? 1 : 2;
}

const grids = new WeakMap<CompiledTrackJson, TrackGrid>();

export function solverGrid(track: CompiledTrackJson): TrackGrid {
  let grid = grids.get(track);
  if (grid === undefined) {
    grid = gridFromOutline(trackOutline(track), solverStepM(track));
    grids.set(track, grid);
  }
  return grid;
}

/** Offset of the real line (driven 2026 qualifying line) at each solver station; null for a track without one. */
export function realLineOffsets(track: CompiledTrackJson): Float64Array | null {
  const outline = track.outline, real = outline?.realOffsetsM ?? null;
  if (!outline || real === null) return null;
  const n = outline.x.length, count = solverGrid(track).count;
  // The centerline points are not at equal steps: a station is found by its share of the lap.
  const share = [0];
  for (let i = 0; i < n; i++) {
    share.push(share[i]! + Math.hypot(outline.x[(i + 1) % n]! - outline.x[i]!, outline.y[(i + 1) % n]! - outline.y[i]!));
  }
  const offsets = new Float64Array(count);
  for (let j = 0, i = 0; j < count; j++) {
    const at = j / count * share[n]!;
    while (i + 1 < n && share[i + 1]! <= at) i++;
    offsets[j] = real[i]! + (at - share[i]!) / (share[i + 1]! - share[i]!) * (real[(i + 1) % n]! - real[i]!);
  }
  return offsets;
}

const referenceLines = new WeakMap<CompiledTrackJson, CurvatureLineSpec>();

/** The track reference line as a display line, sampled at the solver stations. */
export function referenceLine(track: CompiledTrackJson): CurvatureLineSpec {
  let line = referenceLines.get(track);
  if (line === undefined) {
    const grid = solverGrid(track);
    const samples = new Float64Array(5 * grid.count);
    for (let i = 0; i < grid.count; i++) {
      samples.set([grid.x[i]!, grid.y[i]!, grid.tx[i]!, grid.ty[i]!, grid.kappa[i]!], 5 * i);
    }
    line = { kind: "curvature", pathLengthM: grid.lengthM, samples };
    referenceLines.set(track, line);
  }
  return line;
}

/** Track distance (m along the reference line) of points on a display line. */
export function trackDistances(
  track: CompiledTrackJson,
  line: CurvatureLineSpec,
  parameters: ArrayLike<number>,
): number[] {
  const grid = solverGrid(track);
  const n = grid.count, samples = line.samples.length / 5;
  const result: number[] = [];
  let hint = -1;
  for (let k = 0; k < parameters.length; k++) {
    const sample = Math.min(samples - 1, Math.floor(((parameters[k]! / 64) % 1 + 1) % 1 * samples));
    const x = line.samples[5 * sample]!, y = line.samples[5 * sample + 1]!;
    // The first point is searched over the whole lap; later ones near the previous hit.
    const reach = hint < 0 ? n : Math.max(8, Math.ceil(4 * n / parameters.length));
    let best = Infinity, at = Math.max(0, hint);
    for (let d = hint < 0 ? 0 : -reach; d < reach; d++) {
      const i = ((Math.max(0, hint) + d) % n + n) % n;
      const distance = (grid.x[i]! - x) ** 2 + (grid.y[i]! - y) ** 2;
      if (distance < best) { best = distance; at = i; }
    }
    hint = at;
    result.push(at * grid.stepM);
  }
  // A line that starts just before the start line must not jump by one lap.
  for (let k = 1; k < result.length; k++) {
    if (result[k]! < result[k - 1]! - 0.5 * grid.lengthM) result[k] = result[k]! + grid.lengthM;
  }
  if (result.length > 1 && result[0]! > 0.5 * grid.lengthM) result[0] = result[0]! - grid.lengthM;
  return result;
}
