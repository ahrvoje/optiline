// Builds src/model/circuit-data.ts from the source files in tracks/source.
// Run: node tools/build-circuits.mjs
//
// Each circuit has <id>.json (facts, turn list) and <id>.csv with the columns
// x_m, y_m, w_tr_right_m, w_tr_left_m: centerline points in driving order from
// the timing line and the distance to the right and left track edge.
// The Madring is the exception: its centerline and width table are prepared here.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

const source = name => new URL(`../tracks/source/${name}`, import.meta.url);
const readCsv = name => readFileSync(source(name), "utf8")
  .split(/\r?\n/).filter(line => line.trim() && !line.startsWith("#") && !/^[a-z]/i.test(line))
  .map(line => line.split(","));
const readJson = name => JSON.parse(readFileSync(source(name), "utf8"));

function cumulative(points) {
  const s = [0];
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    s.push(s[i] + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  return s;
}

/** Closed polyline with attached values, resampled at a uniform step by linear interpolation. */
function resample(points, step) {
  const s = cumulative(points), total = s[points.length], count = Math.round(total / step), out = [];
  let k = 0;
  for (let i = 0; i < count; i++) {
    const target = total * i / count;
    while (s[k + 1] < target) k++;
    const a = points[k], b = points[(k + 1) % points.length], t = (target - s[k]) / (s[k + 1] - s[k]);
    out.push(a.map((value, axis) => value + t * (b[axis] - value)));
  }
  return out;
}

function radiusAt(points, i) {
  const n = points.length, a = points[(i + n - 1) % n], b = points[i], c = points[(i + 1) % n];
  const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
  const product = Math.hypot(b[0] - a[0], b[1] - a[1]) * Math.hypot(c[0] - b[0], c[1] - b[1]) *
    Math.hypot(c[0] - a[0], c[1] - a[1]);
  return Math.abs(cross) < 1e-12 ? Infinity : product / (2 * Math.abs(cross));
}

/** Binomial smoothing of x,y; each pass adds about 0.7 point spacings of blur. */
function smooth(points, passes) {
  let line = points;
  for (let pass = 0; pass < passes; pass++) {
    const n = line.length;
    line = line.map((point, i) => {
      const a = line[(i + n - 1) % n], b = line[(i + 1) % n];
      return [0.25 * a[0] + 0.5 * point[0] + 0.25 * b[0], 0.25 * a[1] + 0.5 * point[1] + 0.25 * b[1],
        ...point.slice(2)];
    });
  }
  return line;
}

/**
 * Smooth x,y only where the centerline is tighter than the track allows: the
 * radius must exceed the edge distance on the inside of the turn by 1.5 m,
 * and 7 m in any case. Otherwise the inner track edge would fold over itself.
 * A circuit can set a larger floor (`minRadiusM`) where its mapped line is
 * known to be tighter than the real track.
 */
function relaxTightCorners(points, reach, floorRadius) {
  let line = points.map(point => [...point]);
  for (let pass = 0; pass < 600; pass++) {
    const n = line.length, weight = new Float64Array(n);
    let tight = 0;
    for (let i = 0; i < n; i++) {
      const a = line[(i + n - 1) % n], b = line[i], c = line[(i + 1) % n];
      const left = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) > 0;
      // Columns: x, y, right, left. A left turn has the left edge on its inside.
      if (radiusAt(line, i) >= Math.max(7, floorRadius, (left ? b[3] : b[2]) + 1.5)) continue;
      tight++;
      for (let d = -reach; d <= reach; d++) {
        const k = ((i + d) % n + n) % n;
        weight[k] = Math.max(weight[k], 1 - Math.abs(d) / (reach + 1));
      }
    }
    if (tight === 0) return { line, passes: pass };
    line = line.map((point, i) => {
      const a = line[(i + n - 1) % n], b = line[(i + 1) % n], w = 0.5 * weight[i];
      return [point[0] + w * (0.5 * (a[0] + b[0]) - point[0]), point[1] + w * (0.5 * (a[1] + b[1]) - point[1]),
        ...point.slice(2)];
    });
  }
  throw new Error("tight-corner relaxation did not converge");
}

function nearestDistance(points, s, x, y) {
  let best = Infinity, at = 0;
  for (let i = 0; i < points.length; i++) {
    const d = Math.hypot(points[i][0] - x, points[i][1] - y);
    if (d < best) { best = d; at = s[i]; }
  }
  return at;
}

/** Madring: OpenStreetMap centerline with small kinks, promoter width table. */
function madringSource() {
  const raw = readCsv("madring-centerline.csv").map(row => [Number(row[0]), Number(row[1])]);
  // The mapped street sections carry small kinks: a blur of about 3.5 m removes them.
  const line = smooth(resample(raw, 2), 6);
  const s = cumulative(line), length = s[line.length];
  const corners = readCsv("madring-corners.csv").map(row => ({
    number: Number(row[0]), name: row[3] ?? "", distanceM: nearestDistance(line, s, Number(row[1]), Number(row[2])),
  }));
  // Full track width at each turn (m), from madring.com; 12 m elsewhere.
  // Pit straight: no figure is published; 15 m is assumed (Turn 22 exit 14.88 m, Turn 1 15 m).
  const turnWidth = { 1: 15, 2: 12.5, 4: 12.5, 5: 12.5, 6: 11.5, 13: 14.5, 18: 25, 19: 11.5, 22: 13.5 };
  const knots = [[0, 15], ...corners.map(corner => [corner.distanceM, turnWidth[corner.number] ?? 12]),
    [length, 15]].sort((a, b) => a[0] - b[0]);
  const points = line.map((point, i) => {
    let k = 0;
    while (k + 2 < knots.length && knots[k + 1][0] <= s[i]) k++;
    const [s0, w0] = knots[k], [s1, w1] = knots[k + 1];
    const width = w0 + (w1 - w0) * Math.min(1, Math.max(0, (s[i] - s0) / Math.max(1e-9, s1 - s0)));
    return [point[0], point[1], width / 2, width / 2];
  });
  return { points, corners, sourceLength: length };
}

function standardSource(id, facts) {
  const points = readCsv(`${id}.csv`).map(row => row.slice(0, 4).map(Number));
  const sourceLength = cumulative(points)[points.length];
  // Turn distances refer to the source centerline.
  return { points, corners: facts.corners ?? [], sourceLength };
}

/** Short credit line shown in the viewer. */
const attribution = facts => facts.attribution ?? (/odbl|openstreetmap/i.test(facts.licence ?? "") ?
  "Centerline: © OpenStreetMap contributors (ODbL). Widths: published figures, see tracks/source." :
  "Centerline and widths: TUMFTM racetrack-database (LGPL-3.0).");

const racePasses = existsSync(source("overtakes-2026.json")) ? readJson("overtakes-2026.json") : {};
const calibration = existsSync(source("calibration.json")) ? readJson("calibration.json") : {};
const realLines = existsSync(source("real-lines-2026.json")) ? readJson("real-lines-2026.json") : {};
/** The stored offsets belong to one centerline; after a geometry change they are left out until the fit runs again. */
function realOffsets(id, pointCount) {
  const line = realLines[id];
  if (!line) return null;
  if (line.pointCount === pointCount) return line.offsetsM;
  console.warn(`${id}: real line has ${line.pointCount} points, centerline has ${pointCount}; run tools/fit-real-lines.ts again`);
  return null;
}
const edgeCorrections = existsSync(source("edge-corrections-2026.json")) ? readJson("edge-corrections-2026.json") : {};
/** Change of the edge distances from the driven line (tools/fit-track-edges.ts); it belongs to one centerline, like the real line. */
function edgeCorrection(id, pointCount) {
  const correction = edgeCorrections[id];
  if (!correction) return null;
  if (correction.pointCount === pointCount) return correction;
  console.warn(`${id}: edge correction has ${correction.pointCount} points, centerline has ${pointCount}; run tools/fit-track-edges.ts again`);
  return null;
}
/**
 * Usable kerb beyond each track edge, m, unless a circuit file sets kerbAllowanceM (0 for a
 * circuit lined with walls). With 0.5 m the wheels of one side can run on the kerb. On the 2026
 * pole laps of circuits with measured geometry the car centre goes beyond the no-kerb limit at
 * about half of the apexes, by 0.6 to 1.2 m at a quarter of them. With 1 m the optimal line
 * uses more kerb than those laps do: its apex is 1.2 m further inside on average.
 */
const KERB_M = 0.5;
const fixed = (values, digits) => `[${values.map(value => Number(value.toFixed(digits))).join(",")}]`;
const circuits = [];
for (const file of readdirSync(source("")).filter(name => name.endsWith(".json") && !["calibration.json", "overtakes-2026.json", "real-lines-2026.json", "edge-corrections-2026.json"].includes(name))) {
  const facts = readJson(file), id = facts.id;
  const raw = id === "madring" ? madringSource() : standardSource(id, facts);
  const relaxed = relaxTightCorners(resample(raw.points, 2), 5, facts.minRadiusM ?? 0);
  const points = resample(relaxed.line, 4);
  const length = cumulative(points)[points.length];
  let minRadius = Infinity;
  for (let i = 0; i < points.length; i++) minRadius = Math.min(minRadius, radiusAt(points, i));
  circuits.push({ facts, points, length, corners: raw.corners.map(corner => ({
    number: corner.number, name: corner.name ?? "", distanceM: corner.distanceM * length / raw.sourceLength,
  })) });
  console.log(`${id.padEnd(18)} ${String(points.length).padStart(5)} points ${length.toFixed(0).padStart(5)} m ` +
    `(official ${facts.officialLengthM} m) relaxation passes ${String(relaxed.passes).padStart(3)} ` +
    `min radius ${minRadius.toFixed(1).padStart(5)} m grip ${calibration[id]?.gripFactor ?? "-"}`);
}
// Season order; a circuit whose 2026 race was cancelled has no round and goes last.
circuits.sort((a, b) => (a.facts.round ?? 99) - (b.facts.round ?? 99) || a.facts.id.localeCompare(b.facts.id));

const entry = ({ facts, points, corners }) => { const correction = edgeCorrection(facts.id, points.length); return `  {
    id: ${JSON.stringify(facts.id)},
    name: ${JSON.stringify(facts.name)},
    grandPrix: ${JSON.stringify(facts.grandPrix)},
    round: ${facts.round ?? null},
    officialLengthM: ${facts.officialLengthM},
    turns: ${facts.turns},
    direction: ${JSON.stringify(facts.direction)},
    attribution: ${JSON.stringify(attribution(facts))},
    pole2026S: ${facts.pole2026 && facts.pole2026.wet !== true ? facts.pole2026.timeS : null},
    gripFactor: ${calibration[facts.id]?.gripFactor ?? 1},
    kerbM: ${facts.kerbAllowanceM ?? KERB_M},
    racePassesM: ${racePasses[facts.id] ? fixed(racePasses[facts.id].positionsM, 0) : null},
    realOffsetsM: ${realOffsets(facts.id, points.length) ? fixed(realOffsets(facts.id, points.length), 1) : null},
    x: ${fixed(points.map(point => point[0]), 2)},
    y: ${fixed(points.map(point => point[1]), 2)},
    edgeCorrectionKey: ${JSON.stringify(correction?.key ?? null)},
    left: ${fixed(points.map((point, i) => point[3] + (correction?.leftM[i] ?? 0)), 2)},
    right: ${fixed(points.map((point, i) => point[2] + (correction?.rightM[i] ?? 0)), 2)},
    corners: [${corners.map(corner =>
    `{number:${corner.number},name:${JSON.stringify(corner.name)},distanceM:${corner.distanceM.toFixed(1)}}`).join(",")}],
  },`; };

const output = `/** Generated by tools/build-circuits.mjs from tracks/source. Do not edit. */
export interface CircuitCorner { number: number; name: string; distanceM: number; }
export interface CircuitData {
  id: string;
  name: string;
  grandPrix: string;
  /** Race number in the 2026 season as run; null if the race was cancelled. */
  round: number | null;
  officialLengthM: number;
  turns: number;
  direction: "clockwise" | "counterclockwise";
  attribution: string;
  /** 2026 pole lap in seconds; null if there is none yet or it was set on a wet track. */
  pole2026S: number | null;
  /** Tire grip of this track relative to the F1 car preset (see tools/calibrate-circuits.ts). */
  gripFactor: number;
  /** Width of usable kerb beyond each track edge, m: the car may leave the edge by this much. */
  kerbM: number;
  /**
   * Distance from the timing line of every on-track pass of the 2026 race
   * (tracks/source/overtakes-2026.json); null if there is no usable race data.
   */
  racePassesM: number[] | null;
  /**
   * Driven line of the fastest 2026 qualifying laps (tracks/source/real-lines-2026.json): offset from the
   * centerline at each point, left positive, in metres; null if there is no position data.
   */
  realOffsetsM: number[] | null;
  /** Centerline points in metres (x east, y north), in driving order from the timing line. */
  x: number[];
  y: number[];
  /**
   * Key of the edge correction in tracks/source/edge-corrections-2026.json that left and right
   * include; null if they are the source edges. tools/fit-track-edges.ts needs it to find the source edges.
   */
  edgeCorrectionKey: string | null;
  /** Distance from the centerline to the left and right track edge at each point. */
  left: number[];
  right: number[];
  corners: CircuitCorner[];
}

export const CIRCUIT_DATA: CircuitData[] = [
${circuits.map(entry).join("\n")}
];
`;
writeFileSync(new URL("../src/model/circuit-data.ts", import.meta.url), output.replace(/\n/g, "\r\n"));
console.log(`${circuits.length} circuits written`);
