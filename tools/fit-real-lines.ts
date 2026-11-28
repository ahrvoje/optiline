// Places the driven line of the fastest 2026 qualifying laps on each circuit and compares it with the
// optimal line.
// Run: node tools/fetch-qualifying-lines.mjs <directory>
//      npx vite-node --config vitest.config.ts tools/fit-real-lines.ts <directory>
//      node tools/build-circuits.mjs
// It writes tracks/source/real-lines-2026.json: for each circuit the lateral offset of the real
// line from the centerline (left positive, metres) at every centerline point of circuit-data.ts.
//
// Method. The OpenF1 position trace has its own coordinate frame, in units of 0.1 m. A rigid
// transform (shift and rotation; mirror if that fits better) maps it onto the centerline: first
// with pairs at the same share of the lap, then refined with the nearest centerline point of each
// sample. The transform has 3 free values, so it cannot bend the real line toward the centerline.
// The scale is not fitted: a fitted scale would grow the real line until it lies around the
// centerline, although a driven lap is shorter than the centerline.
//
// One lap has a sample only every 10 to 25 m. The fastest laps of several drivers are in the same
// coordinate frame, so they get one common transform. The real line at a centerline point is the
// value there of a parabola fitted to the samples near it (local regression). A parabola follows
// the line through an apex without cutting its peak, and a driven line has no kinks. Samples far
// from the median of their neighbourhood get no weight, which removes the errors of a single lap.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CIRCUIT_DATA, type CircuitData } from "@/model/circuit-data";
import { CIRCUIT_TRACKS } from "@/model/circuits";
import { detectCorners } from "@/solver/analysis";
import { solverGrid } from "@/solver/track-model";
import { solveTrajectory } from "@/solver/trajectory";

const directory = process.argv[2];
if (!directory) throw new Error("usage: fit-real-lines.ts <telemetry directory>");
const watchdog = setTimeout(() => { console.error("time limit reached"); process.exit(2); }, 9 * 60 * 1000);

type Point = [number, number];
interface Telemetry { sessionKey: number; laps: { driverNumber: number; lapNumber: number; lapDurationS: number; location: number[][] }[]; }
/** Samples within this distance of a centerline point give its offset; the distance doubles until MIN_SAMPLES are found. */
const WINDOW_M = 12, MIN_SAMPLES = 12;
/** A sample further from the median of its neighbourhood than this many median distances has no weight. */
const OUTLIER_FACTOR = 4;
const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b), half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
};

/** Least-squares rigid map z -> a z + b with |a| = 1 (or a conj(z) + b with mirror) from points to targets, as complex numbers. */
function rigid(points: Point[], targets: Point[], mirror: boolean): (point: Point) => Point {
  const n = points.length, sign = mirror ? -1 : 1;
  let px = 0, py = 0, tx = 0, ty = 0;
  for (let k = 0; k < n; k++) { px += points[k]![0]; py += sign * points[k]![1]; tx += targets[k]![0]; ty += targets[k]![1]; }
  px /= n; py /= n; tx /= n; ty /= n;
  let re = 0, im = 0;
  for (let k = 0; k < n; k++) {
    const x = points[k]![0] - px, y = sign * points[k]![1] - py, u = targets[k]![0] - tx, v = targets[k]![1] - ty;
    re += u * x + v * y; im += v * x - u * y;
  }
  const size = Math.hypot(re, im);
  re /= size; im /= size;
  return ([x, y]) => { const dx = x - px, dy = sign * y - py; return [tx + re * dx - im * dy, ty + im * dx + re * dy]; };
}

/** Closed centerline with the distance of each point from the timing line. */
function centerline(data: CircuitData): { points: Point[]; distance: number[]; length: number } {
  const points = data.x.map((x, i): Point => [x, data.y[i]!]), distance = [0];
  for (let i = 0; i < points.length; i++) {
    const next = points[(i + 1) % points.length]!;
    distance.push(distance[i]! + Math.hypot(next[0] - points[i]![0], next[1] - points[i]![1]));
  }
  return { points, distance, length: distance[points.length]! };
}

/** Nearest place on the centerline within 4 % of the lap around a guessed distance: [distance, left offset]. */
function project(line: ReturnType<typeof centerline>, point: Point, guessM: number): [number, number] {
  const n = line.points.length, reach = Math.ceil(0.04 * n);
  const middle = Math.round(guessM / line.length * n);
  let best: [number, number] = [0, 0], bestSquare = Infinity;
  for (let k = middle - reach; k <= middle + reach; k++) {
    const i = ((k % n) + n) % n, a = line.points[i]!, b = line.points[(i + 1) % n]!;
    const sx = b[0] - a[0], sy = b[1] - a[1], length = Math.hypot(sx, sy);
    const along = Math.min(length, Math.max(0, ((point[0] - a[0]) * sx + (point[1] - a[1]) * sy) / length));
    const dx = point[0] - a[0] - along * sx / length, dy = point[1] - a[1] - along * sy / length;
    if (dx * dx + dy * dy < bestSquare) {
      bestSquare = dx * dx + dy * dy;
      // Left of the driving direction is positive.
      best = [line.distance[i]! + along, (sx * dy - sy * dx) / length];
    }
  }
  return best;
}

const stored: Record<string, { source: string; pointCount: number; offsetsM: number[] }> = {};
CIRCUIT_DATA.forEach((data, index) => {
  const file = join(directory, `${data.id}-laps.json`);
  if (data.pole2026S === null || !existsSync(file)) return;
  const telemetry = JSON.parse(readFileSync(file, "utf8")) as Telemetry;
  if (Math.abs(telemetry.laps[0]!.lapDurationS - data.pole2026S) > 0.05) return;
  const line = centerline(data), n = line.points.length;
  // Position samples of all laps, each with a first guess of its distance from the timing line.
  const raw: Point[] = [], guess: number[] = [];
  for (const lap of telemetry.laps) {
    // Without frozen repeats.
    const rows = lap.location.filter((row, k, all) => row[0]! >= 0 && row[0]! <= lap.lapDurationS &&
      (k === 0 || row[1] !== all[k - 1]![1] || row[2] !== all[k - 1]![2]));
    const points = rows.map((row): Point => [row[1]!, row[2]!]);
    const travelled = [0];
    for (let k = 1; k < points.length; k++) travelled.push(travelled[k - 1]! + Math.hypot(points[k]![0] - points[k - 1]![0], points[k]![1] - points[k - 1]![1]));
    // The first sample is up to one sample interval after the timing line.
    const lead = rows[0]![0]! / lap.lapDurationS * line.length;
    raw.push(...points);
    guess.push(...travelled.map(value => lead + value / (travelled[points.length - 1]! + 1e-9) * (line.length - lead)));
  }
  const at = (distanceM: number): Point => {
    const share = ((distanceM / line.length) % 1 + 1) % 1 * n, i = Math.floor(share) % n, t = share - Math.floor(share);
    const a = line.points[i]!, b = line.points[(i + 1) % n]!;
    return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
  };
  const residual = (map: (point: Point) => Point): number => raw.reduce((sum, point, k) => {
    const mapped = map(point), target = at(guess[k]!);
    return sum + (mapped[0] - target[0]) ** 2 + (mapped[1] - target[1]) ** 2;
  }, 0);
  const targets = guess.map(at);
  const plain = rigid(raw, targets, false), mirrored = rigid(raw, targets, true);
  const mirror = residual(mirrored) < residual(plain);
  let map = mirror ? mirrored : plain;
  let placed: [number, number][] = [];
  for (let pass = 0; pass < 12; pass++) {
    placed = raw.map((point, k) => project(line, map(point), placed[k]?.[0] ?? guess[k]!));
    map = rigid(raw, placed.map(([distance]) => at(distance)), mirror);
  }
  placed = raw.map((point, k) => project(line, map(point), placed[k]![0]));
  // Offset at every centerline point: weighted least-squares parabola through the samples near it.
  // The spread is the median distance of these samples from the parabola.
  let spreadSum = 0;
  const offsets = line.points.map((_, i) => {
    // [signed distance from the point as a share of the window, offset]
    let near: [number, number][] = [];
    for (let window = WINDOW_M; near.length < MIN_SAMPLES; window *= 2) {
      near = [];
      for (const [distance, offset] of placed) {
        const gap = ((((distance - line.distance[i]!) % line.length) + line.length * 1.5) % line.length) - line.length / 2;
        if (Math.abs(gap) <= window) near.push([gap / window, offset]);
      }
    }
    const middle = median(near.map(([, offset]) => offset));
    const limit = OUTLIER_FACTOR * Math.max(0.1, median(near.map(([, offset]) => Math.abs(offset - middle))));
    // Normal equations of offset = c0 + c1 u + c2 u^2 with tricube weights; m[j] is the sum of w u^j.
    const m = [0, 0, 0, 0, 0], r = [0, 0, 0];
    for (const [u, offset] of near) {
      if (Math.abs(offset - middle) > limit) continue;
      const w = (1 - Math.abs(u) ** 3) ** 3 + 1e-6;
      for (let j = 0; j < 5; j++) m[j]! += w * u ** j;
      for (let j = 0; j < 3; j++) r[j]! += w * u ** j * (offset - middle);
    }
    // c0 by Cramer's rule; a small ridge on c1 and c2 keeps a one-sided neighbourhood solvable.
    const a = m[0]!, b = m[1]!, c = m[2]!, d = m[2]! + 1e-3 * m[0]!, e = m[3]!, f = m[4]! + 1e-3 * m[0]!;
    const determinant = a * (d * f - e * e) - b * (b * f - e * c) + c * (b * e - d * c);
    const value = middle + (r[0]! * (d * f - e * e) - b * (r[1]! * f - e * r[2]!) + c * (r[1]! * e - d * r[2]!)) / determinant;
    spreadSum += median(near.map(([, offset]) => Math.abs(offset - value)));
    return value;
  });
  stored[data.id] = {
    source: `OpenF1 session ${telemetry.sessionKey}, fastest laps of drivers ${telemetry.laps.map(lap => lap.driverNumber).join(", ")}`,
    pointCount: n, offsetsM: offsets.map(value => Number(value.toFixed(2))),
  };

  // Comparison with the optimal line of the model at the same centerline points.
  const track = CIRCUIT_TRACKS[index]!, grid = solverGrid(track);
  const solved = solveTrajectory(grid, track.vehiclePreset!);
  let square = 0, squareCenter = 0, outside = 0, dot = 0, modelSquare = 0, sameSide = 0, wide = 0;
  for (let i = 0; i < n; i++) {
    const model = solved.offsets[Math.round(line.distance[i]! / line.length * grid.count) % grid.count]!, real = offsets[i]!;
    square += (model - real) ** 2; squareCenter += real * real; dot += model * real; modelSquare += model * model;
    if (real > data.left[i]! || real < -data.right[i]!) outside++;
    if (Math.abs(model) > 2) { wide++; if (model * real > 0) sameSide++; }
  }
  // At each corner apex: is the real line on the inside, and how far toward the inside edge?
  let inside = 0, reachSum = 0, modelReach = 0;
  const cornerList = detectCorners(grid, track);
  for (const corner of cornerList) {
    const i = Math.round(corner.apex / grid.count * n) % n, sign = corner.direction === "L" ? 1 : -1;
    const edge = sign > 0 ? data.left[i]! : data.right[i]!;
    if (sign * offsets[i]! > 0) inside++;
    reachSum += sign * offsets[i]! / edge;
    modelReach += sign * solved.offsets[corner.apex]! / edge;
  }
  console.log(data.id.padEnd(18), mirror ? "mirror" : "      ",
    "| apex on the inside", inside, "of", cornerList.length, "| mean apex reach real", (reachSum / cornerList.length).toFixed(2), "model", (modelReach / cornerList.length).toFixed(2), "|", "samples", String(raw.length).padStart(4), "| spread between laps m", (spreadSum / n).toFixed(2),
    "| real to optimal RMS m", Math.sqrt(square / n).toFixed(2), "| real to centerline RMS m", Math.sqrt(squareCenter / n).toFixed(2),
    "| correlation", (dot / Math.sqrt(modelSquare * squareCenter)).toFixed(2),
    "| same side where optimal is >2 m off center %", (100 * sameSide / Math.max(1, wide)).toFixed(0),
    "| real centre outside the track %", (100 * outside / n).toFixed(0));
});
writeFileSync(new URL("../tracks/source/real-lines-2026.json", import.meta.url), JSON.stringify(stored, null, 1).split("\n").join("\r\n") + "\r\n");
clearTimeout(watchdog);
