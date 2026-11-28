// Fits the Formula 1 car parameters to the speed traces of the 2026 pole laps.
// Run: node tools/fetch-pole-telemetry.mjs <directory>
//      npx vite-node --config vitest.config.ts tools/calibrate-vehicle.ts <directory> [rounds] [circuit id]
// With a circuit id it also prints the model and the real speed of that circuit every 50 m.
// It prints the car of every round for DEFAULT_VEHICLE in src/model/contracts.ts. After a change there, run
// tools/calibrate-circuits.ts and tools/build-circuits.mjs again.
//
// Method. Only circuits with measured geometry (TUMFTM) and a dry pole lap are used. One round:
// 1. Solve the optimal line of each circuit with the current car.
// 2. Keep the lines fixed. Search the car parameters (Nelder-Mead) that give the least squared
//    difference between the model speed and the real speed, every second of the lap counted equally,
//    plus the mean squared difference of the corner minimum speeds, plus the squared difference of
//    the top speed. The corner term separates tire grip from downforce, and the top-speed term
//    separates power from drag; the trace alone does neither. For every trial car,
//    each circuit gets the grip factor that makes its lap time equal to the pole lap.
// The grip factors are then scaled to a median of 1 and the scale goes into the car.
// The lines move when the car changes, so a round can make the result worse. Each round goes only
// half of the way to its fitted car, and the car with the least objective on its own optimal lines
// is the result.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { DEFAULT_VEHICLE, type VehicleSettings } from "@/model/contracts";
import { CIRCUIT_DATA } from "@/model/circuit-data";
import { CIRCUIT_TRACKS } from "@/model/circuits";
import { dynamicsFromVehicle, LapModel } from "@/solver/lap-model";
import type { TrackGrid } from "@/solver/track-grid";
import { solverGrid } from "@/solver/track-model";
import { solveTrajectory } from "@/solver/trajectory";

const directory = process.argv[2];
const rounds = Number(process.argv[3] ?? 3);
if (!directory) throw new Error("usage: calibrate-vehicle.ts <telemetry directory> [rounds]");
const watchdog = setTimeout(() => { console.error("time limit reached"); process.exit(2); }, 9.5 * 60 * 1000);

const MEASURED = new Set([
  "austin", "hungaroring", "mexico-city", "montreal", "monza", "sepang", "shanghai", "silverstone",
  "spa-francorchamps", "spielberg", "suzuka",
]);
/** Samples of one lap, uniform in distance. */
const SAMPLES = 1024;
// The friction-ellipse exponent stays at 2: the traces do not determine it (1.6 to 2.2 fit equally well).
const FITTED = ["axPlus0", "axMinus0", "ay0", "dragAreaM2", "downforceAreaM2", "powerKw"] as const;
const GRIP_SCALED = ["axPlus0", "axMinus0", "ay0"] as const;

interface Circuit {
  id: string; grid: TrackGrid; poleS: number;
  /** Real speed in m/s at SAMPLES points, uniform in distance from the timing line. */
  real: Float64Array;
  /** Time share of each sample (1 / speed) where the real speed is known, else 0. */
  weight: Float64Array;
  /** Highest known real speed, m/s. */
  top: number;
  /** Samples where the real speed has a corner minimum. */
  apexes: number[];
  offsets: Float64Array; grip: number; shift: number;
}

/** Local minima of the real speed: lower than every known sample within 150 m, and below 300 km/h. */
function cornerMinima(grid: TrackGrid, real: Float64Array, weight: Float64Array): number[] {
  const reach = Math.round(150 / grid.lengthM * SAMPLES), list: number[] = [];
  for (let k = 0; k < SAMPLES; k++) {
    if (!(weight[k]! > 0) || real[k]! > 300 / 3.6) continue;
    let lowest = true;
    for (let d = -reach; d <= reach && lowest; d++) {
      const j = (k + d + SAMPLES) % SAMPLES;
      if (!(weight[j]! > 0) || real[j]! < real[k]! || (real[j] === real[k] && d < 0)) lowest = false;
    }
    if (lowest) list.push(k);
  }
  return list;
}

/** Mean squared difference of the corner minimum speeds; the model minimum is taken within 75 m. */
function cornerSquare(model: Float64Array, circuit: Circuit): number {
  const reach = Math.round(75 / circuit.grid.lengthM * SAMPLES);
  let sum = 0;
  for (const k of circuit.apexes) {
    let least = Infinity;
    for (let d = -reach; d <= reach; d++) least = Math.min(least, model[(k + circuit.shift + d + 2 * SAMPLES) % SAMPLES]!);
    sum += (least - circuit.real[k]!) ** 2;
  }
  return sum / Math.max(1, circuit.apexes.length);
}

/**
 * Speed of the pole lap at SAMPLES points, uniform in driven distance. The distance comes from
 * the position trace, so an error of the speed signal cannot move a corner along the lap.
 * OpenF1 marks a frozen sample with throttle or brake above 100; a point with no valid speed
 * or position sample within GAP_S on each side gets weight 0.
 */
const GAP_S = 0.75;
function realSpeed(file: string): { lapS: number; speed: Float64Array; weight: Float64Array } {
  const data = JSON.parse(readFileSync(file, "utf8")) as { lapDurationS: number; car: number[][]; location: number[][] };
  const lapS = data.lapDurationS;
  const places = data.location.filter((row, index, all) => index === 0 ||
    (row[0]! > all[index - 1]![0]! && (row[1] !== all[index - 1]![1] || row[2] !== all[index - 1]![2])));
  const travelled = [0];
  for (let k = 1; k < places.length; k++) {
    travelled.push(travelled[k - 1]! + Math.hypot(places[k]![1]! - places[k - 1]![1]!, places[k]![2]! - places[k - 1]![2]!));
  }
  /** Distance at a time, and the time span of the two position samples around it. */
  const distanceAt = (time: number): [number, number] => {
    let k = 1;
    while (k < places.length - 1 && places[k]![0]! < time) k++;
    const t0 = places[k - 1]![0]!, t1 = places[k]![0]!;
    return [travelled[k - 1]! + (travelled[k]! - travelled[k - 1]!) * (time - t0) / (t1 - t0), t1 - t0];
  };
  const start = distanceAt(0)[0], length = distanceAt(lapS)[0] - start;
  // Valid speed samples as (lap share, speed, time).
  const rows = data.car
    .filter((row, index, all) => (index === 0 || row[0]! > all[index - 1]![0]!) && row[2]! <= 100 && row[3]! <= 100)
    .filter(row => row[0]! > -2 && row[0]! < lapS + 2 && distanceAt(row[0]!)[1] <= 2 * GAP_S)
    .map(row => [(distanceAt(row[0]!)[0] - start) / length, row[1]! / 3.6, row[0]!]);
  const speed = new Float64Array(SAMPLES), weight = new Float64Array(SAMPLES);
  for (let k = 0, j = 0; k < SAMPLES; k++) {
    const target = k / SAMPLES;
    while (j < rows.length - 2 && rows[j + 1]![0]! < target) j++;
    const a = rows[j]!, b = rows[j + 1]!;
    if (!(a[0]! <= target && target <= b[0]!) || b[2]! - a[2]! > 2 * GAP_S) continue;
    speed[k] = a[1]! + (b[1]! - a[1]!) * (target - a[0]!) / Math.max(1e-9, b[0]! - a[0]!);
    // Samples are uniform in distance; 1 / speed makes every second of the lap count equally.
    weight[k] = 1 / speed[k]!;
  }
  return { lapS, speed, weight };
}

/** Speed of the evaluated model line, resampled like the real lap. */
function modelSpeed(model: LapModel): Float64Array {
  const n = model.count;
  let total = 0;
  for (let i = 0; i < n; i++) total += model.length[i]!;
  const speed = new Float64Array(SAMPLES);
  let i = 0, before = 0;
  for (let k = 0; k < SAMPLES; k++) {
    const target = total * k / SAMPLES;
    while (before + model.length[i]! < target) { before += model.length[i]!; i++; }
    const a = Math.sqrt(model.q[i]!), b = Math.sqrt(model.q[(i + 1) % n]!);
    speed[k] = a + (b - a) * (target - before) / model.length[i]!;
  }
  return speed;
}

const meanSquare = (model: Float64Array, circuit: Circuit, shift = circuit.shift): number => {
  let sum = 0, count = 0;
  for (let k = 0; k < SAMPLES; k++) {
    sum += circuit.weight[k]! * (model[(k + shift + SAMPLES) % SAMPLES]! - circuit.real[k]!) ** 2;
    count += circuit.weight[k]!;
  }
  return sum / count;
};

const scaled = (vehicle: VehicleSettings, grip: number): VehicleSettings => {
  const result = { ...vehicle };
  for (const key of GRIP_SCALED) result[key] = vehicle[key] * grip;
  return result;
};

/** Evaluated model of the fixed line with the grip factor that reproduces the pole lap; null if not drivable. */
function matched(circuit: Circuit, vehicle: VehicleSettings): { model: LapModel; grip: number } | null {
  let grip = circuit.grip;
  for (let pass = 0; pass < 12; pass++) {
    const model = new LapModel(circuit.grid, dynamicsFromVehicle(scaled(vehicle, grip)));
    const lap = model.evaluate(circuit.offsets);
    if (!Number.isFinite(lap)) return null;
    if (Math.abs(lap - circuit.poleS) < 0.003 || pass === 11) return { model, grip };
    grip = Math.min(1.6, Math.max(0.5, grip * (lap / circuit.poleS) ** (1 / 0.45)));
  }
  return null;
}

function loss(circuits: Circuit[], vehicle: VehicleSettings): number {
  let sum = 0;
  for (const circuit of circuits) {
    const fit = matched(circuit, vehicle);
    if (fit === null) return Infinity;
    const model = modelSpeed(fit.model);
    sum += meanSquare(model, circuit) + cornerSquare(model, circuit) + (Math.max(...model) - circuit.top) ** 2;
  }
  return sum / circuits.length;
}

/** Nelder-Mead minimum of f from a start point with a given first step. */
function minimize(f: (x: number[]) => number, start: number[], step: number, evaluations: number): number[] {
  const n = start.length;
  const points = [start, ...start.map((_, i) => start.map((value, j) => value + (i === j ? step : 0)))]
    .map(x => ({ x, value: f(x) }));
  const along = (a: number[], b: number[], t: number): number[] => a.map((value, i) => value + t * (b[i]! - value));
  for (let used = n + 1; used < evaluations;) {
    points.sort((a, b) => a.value - b.value);
    const worst = points[n]!;
    const centroid = start.map((_, i) => points.slice(0, n).reduce((sum, point) => sum + point.x[i]!, 0) / n);
    const tryAt = (t: number) => { const x = along(centroid, worst.x, t); used++; return { x, value: f(x) }; };
    const reflected = tryAt(-1);
    if (reflected.value < points[0]!.value) {
      const expanded = tryAt(-2);
      points[n] = expanded.value < reflected.value ? expanded : reflected;
    } else if (reflected.value < points[n - 1]!.value) points[n] = reflected;
    else {
      const contracted = tryAt(reflected.value < worst.value ? -0.5 : 0.5);
      if (contracted.value < Math.min(worst.value, reflected.value)) points[n] = contracted;
      else for (let i = 1; i <= n; i++) { const x = along(points[0]!.x, points[i]!.x, 0.5); used++; points[i] = { x, value: f(x) }; }
    }
  }
  points.sort((a, b) => a.value - b.value);
  return points[0]!.x;
}

const circuits: Circuit[] = [];
CIRCUIT_DATA.forEach((data, index) => {
  const file = join(directory, `${data.id}-pole.json`);
  if (!MEASURED.has(data.id) || data.pole2026S === null || !existsSync(file)) return;
  const real = realSpeed(file);
  if (Math.abs(real.lapS - data.pole2026S) > 0.05) { console.log(data.id, "telemetry is not the pole lap; left out"); return; }
  const grid = solverGrid(CIRCUIT_TRACKS[index]!);
  circuits.push({ id: data.id, grid, poleS: data.pole2026S, real: real.speed, weight: real.weight, top: Math.max(...real.speed), apexes: cornerMinima(grid, real.speed, real.weight), offsets: new Float64Array(grid.count), grip: data.gripFactor, shift: 0 });
});

let vehicle: VehicleSettings = { ...DEFAULT_VEHICLE };
let best = { vehicle, objective: Infinity };
const report = (title: string): void => {
  console.log(title);
  for (const circuit of circuits) {
    const fit = matched(circuit, vehicle)!;
    const model = modelSpeed(fit.model);
    console.log(" ", circuit.id.padEnd(18), "grip", fit.grip.toFixed(3),
      "speed RMS km/h", (3.6 * Math.sqrt(meanSquare(model, circuit))).toFixed(1).padStart(5),
      "top model/real", (3.6 * Math.max(...model)).toFixed(0), (3.6 * circuit.top).toFixed(0),
      "slowest model/real", (3.6 * Math.min(...model)).toFixed(0), (3.6 * Math.min(...circuit.real.filter((_, k) => circuit.weight[k]! > 0))).toFixed(0),
      "corner minimum RMS km/h", (3.6 * Math.sqrt(cornerSquare(model, circuit))).toFixed(1).padStart(5), "of", circuit.apexes.length,
      "known %", (100 * circuit.weight.filter(value => value > 0).length / SAMPLES).toFixed(0),
      "shift m", (circuit.shift * circuit.grid.lengthM / SAMPLES).toFixed(0));
  }
  const objective = loss(circuits, vehicle);
  if (objective < best.objective) best = { vehicle, objective };
  console.log("  all circuits: objective as km/h", (3.6 * Math.sqrt(objective)).toFixed(2));
};

for (let round = 0; round <= rounds; round++) {
  // Optimal lines of the current car; the timing-line shift of each circuit is fitted within 60 m.
  for (const circuit of circuits) {
    const solved = solveTrajectory(circuit.grid, scaled(vehicle, circuit.grip));
    circuit.offsets = Float64Array.from(solved.offsets);
    const fit = matched(circuit, vehicle);
    if (fit === null) throw new Error(`${circuit.id}: line is not drivable`);
    circuit.grip = fit.grip;
    const model = modelSpeed(fit.model), reach = Math.round(60 / circuit.grid.lengthM * SAMPLES);
    let best = Infinity;
    for (let shift = -reach; shift <= reach; shift++) {
      const value = meanSquare(model, circuit, shift);
      if (value < best) { best = value; circuit.shift = shift; }
    }
  }
  report(round === 0 ? "start" : `after round ${round}`);
  if (round === rounds) break;
  const base = { ...vehicle };
  const decode = (x: number[]): VehicleSettings => {
    const trial = { ...base };
    FITTED.forEach((key, i) => { trial[key] = base[key]! * Math.exp(x[i]!); });
    return trial;
  };
  vehicle = decode(minimize(x => loss(circuits, decode(x)), FITTED.map(() => 0), 0.08, 600).map(value => 0.5 * value));
  // Median grip factor 1: its scale belongs to the car.
  const grips = circuits.map(circuit => matched(circuit, vehicle)!.grip).sort((a, b) => a - b);
  const median = grips[Math.floor(grips.length / 2)]!;
  vehicle = scaled(vehicle, median);
  for (const circuit of circuits) circuit.grip /= median;
  console.log("car:", FITTED.map(key => `${key} ${vehicle[key]!.toFixed(3)}`).join(", "));
}
console.log("result, objective as km/h", (3.6 * Math.sqrt(best.objective)).toFixed(2), ":",
  FITTED.map(key => `${key}: ${best.vehicle[key]!.toFixed(2)}`).join(", "));
const traced = circuits.find(circuit => circuit.id === process.argv[4]);
if (traced) {
  const model = modelSpeed(matched(traced, vehicle)!.model), every = Math.round(50 / traced.grid.lengthM * SAMPLES);
  console.log(`${traced.id}: distance m, model km/h, real km/h`);
  for (let k = 0; k < SAMPLES; k += every) {
    console.log(String(Math.round(k * traced.grid.lengthM / SAMPLES)).padStart(5),
      (3.6 * model[(k + traced.shift + SAMPLES) % SAMPLES]!).toFixed(0).padStart(4),
      traced.weight[k]! > 0 ? (3.6 * traced.real[k]!).toFixed(0).padStart(4) : "   -");
  }
}
clearTimeout(watchdog);
