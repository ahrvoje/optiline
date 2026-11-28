// Calibrates the overtake model on real races.
// Run: npx vite-node --config vitest.config.ts tools/calibrate-overtakes.ts [race-data-directory]
//
// With a directory (filled by tools/fetch-race-data.mjs) the tool first rebuilds
// tracks/source/overtakes-2026.json: it filters the position changes of each race down to on-track
// passes and places each pass on the lap. Then it runs the overtake analysis of every circuit,
// counts the real passes per corner, and fits a Poisson regression
//   passes per race = exp(intercept + a * criticalGap + b * entrySpeed/100 + c * speedDrop/100).
// It prints the coefficients for PASS_MODEL in src/solver/analysis.ts and the result of a
// leave-one-track-out check. Run `node tools/build-circuits.mjs` after a rebuild of the data file.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CIRCUIT_TRACKS } from "@/model/circuits";
import {
  analyzeOvertake, assignPasses, cornerBraking, DEFAULT_OVERTAKE, detectCorners, lineState,
} from "@/solver/analysis";
import { dynamicsFromVehicle } from "@/solver/lap-model";
import { solverGrid } from "@/solver/track-model";
import { solveTrajectory } from "@/solver/trajectory";

interface RacePasses {
  raceLaps: number;
  positionChanges: number;
  removed: Record<string, number>;
  onTrackPasses: number;
  positionsM: number[];
}
const dataFile = new URL("../tracks/source/overtakes-2026.json", import.meta.url);
const rawDirectory = process.argv[2];
/** Circuits whose pit-stop records are incomplete: pit-stop position changes cannot be removed. */
const UNUSABLE = new Set(["las-vegas"]);
const seconds = (text: string): number => Date.parse(text) / 1000;
const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? NaN;

/** On-track passes of one race and their distance from the timing line. */
function racePasses(directory: string, id: string, lapTime: number, stationTime: Float64Array, stepM: number): RacePasses | null {
  const file = (name: string): string => join(directory, `${id}-${name}.json`);
  if (UNUSABLE.has(id) || !existsSync(file("overtakes"))) return null;
  const read = (name: string): any[] => JSON.parse(readFileSync(file(name), "utf8"));
  const changes = read("overtakes"), pits = read("pit"), messages = read("rc").filter(m => m.date).sort((a, b) => seconds(a.date) - seconds(b.date));
  const laps = new Map<number, { lap: number; start: number; duration: number; pitOut: boolean }[]>();
  for (const lap of read("laps")) {
    if (!lap.date_start) continue;
    const list = laps.get(lap.driver_number) ?? [];
    list.push({ lap: lap.lap_number, start: seconds(lap.date_start), duration: lap.lap_duration ?? NaN, pitOut: lap.is_pit_out_lap === true });
    laps.set(lap.driver_number, list);
  }
  const pace = new Map<number, number>();
  let raceLaps = 0;
  for (const [driver, list] of laps) {
    list.sort((a, b) => a.start - b.start);
    list.forEach((lap, k) => { if (!Number.isFinite(lap.duration) && list[k + 1]) lap.duration = list[k + 1]!.start - lap.start; });
    pace.set(driver, median(list.filter(lap => lap.lap > 1 && !lap.pitOut && Number.isFinite(lap.duration)).map(lap => lap.duration)));
    raceLaps = Math.max(raceLaps, ...list.map(lap => lap.lap));
  }
  const lapAt = (driver: number, t: number) => laps.get(driver)?.find(lap => t >= lap.start && t < lap.start + lap.duration);
  // Safety car, virtual safety car, and red flag periods.
  const neutral: [number, number][] = [];
  messages.forEach((message, k) => {
    const text = String(message.message ?? "");
    const until = (pattern: RegExp, extra: number, fallback: number): number => {
      const end = messages.slice(k + 1).find(next => pattern.test(String(next.message ?? "")));
      return end ? seconds(end.date) + extra : seconds(message.date) + fallback;
    };
    if (/^SAFETY CAR DEPLOYED/.test(text)) neutral.push([seconds(message.date), until(/SAFETY CAR IN THIS LAP/, 110, 600)]);
    else if (/VSC DEPLOYED|VIRTUAL SAFETY CAR DEPLOYED/.test(text)) neutral.push([seconds(message.date), until(/VSC ENDING|VIRTUAL SAFETY CAR ENDING/, 10, 300)]);
    else if (/RED FLAG/.test(text)) neutral.push([seconds(message.date), until(/PIT EXIT OPEN/, 300, 1800)]);
  });
  const pitWindows = pits.filter(pit => pit.date).map(pit => {
    const lane = pit.lane_duration ?? pit.pit_duration ?? 25;
    return { driver: pit.driver_number as number, from: seconds(pit.date) - lane - 12, to: seconds(pit.date) + lane + 12 };
  });
  const inPit = (driver: number, t: number): boolean => pitWindows.some(w => w.driver === driver && t >= w.from && t <= w.to);

  const removed = { firstLap: 0, pitStop: 0, neutralized: 0, slowCar: 0, notCloseBehind: 0, noLapRecord: 0 };
  const positionsM: number[] = [];
  for (const change of changes) {
    const t = seconds(change.date), a = change.overtaking_driver_number as number, b = change.overtaken_driver_number as number;
    const lapA = lapAt(a, t), lapB = lapAt(b, t);
    if (!lapA || !lapB) { removed.noLapRecord++; continue; }
    if (lapA.lap <= 1 || lapB.lap <= 1) { removed.firstLap++; continue; }
    if (neutral.some(([from, to]) => t >= from && t <= to)) { removed.neutralized++; continue; }
    if (inPit(a, t) || inPit(b, t)) { removed.pitStop++; continue; }
    // A car far off its own pace was not racing: damage, a spin, or a trip through the pit lane.
    if (lapB.duration > 1.12 * pace.get(b)! || lapA.duration > 1.12 * pace.get(a)!) { removed.slowCar++; continue; }
    // A racing pass comes from close behind: at most 3 s back at the timing line, on the same lap.
    const behind = lapA.start - lapB.start;
    if (lapA.lap !== lapB.lap || !(behind > 0 && behind < 3)) { removed.notCloseBehind++; continue; }
    // Position: the same share of the lap time on the model line.
    const target = (t - lapA.start) / lapA.duration * lapTime;
    let station = 0;
    while (station < stationTime.length - 2 && stationTime[station + 1]! < target) station++;
    positionsM.push(Math.round(station * stepM));
  }
  positionsM.sort((p, q) => p - q);
  return { raceLaps, positionChanges: changes.length, removed, onTrackPasses: positionsM.length, positionsM };
}

interface Row { id: string; label: string; real: number; gap: number; entry: number; drop: number; }
const features = (row: Row): number[] => [1, row.gap, row.entry, row.drop];

function fit(rows: Row[]): number[] {
  const k = 4;
  let beta = [Math.log(rows.reduce((sum, row) => sum + row.real, 0) / rows.length + 1e-9), 0, 0, 0];
  for (let iteration = 0; iteration < 60; iteration++) {
    const gradient = new Array<number>(k).fill(0), hessian = Array.from({ length: k }, () => new Array<number>(k).fill(0));
    for (const row of rows) {
      const x = features(row), mu = Math.exp(Math.min(8, x.reduce((sum, value, i) => sum + value * beta[i]!, 0)));
      for (let i = 0; i < k; i++) {
        gradient[i] = gradient[i]! + (row.real - mu) * x[i]!;
        for (let j = 0; j < k; j++) hessian[i]![j] = hessian[i]![j]! + mu * x[i]! * x[j]!;
      }
    }
    // Small ridge on the slopes; Gauss-Jordan elimination for the Newton step.
    for (let i = 1; i < k; i++) { gradient[i] = gradient[i]! - 0.5 * beta[i]!; hessian[i]![i] = hessian[i]![i]! + 0.5; }
    const a = hessian.map((line, i) => [...line, gradient[i]!]);
    for (let c = 0; c < k; c++) {
      let pivot = c;
      for (let r = c + 1; r < k; r++) if (Math.abs(a[r]![c]!) > Math.abs(a[pivot]![c]!)) pivot = r;
      [a[c], a[pivot]] = [a[pivot]!, a[c]!];
      for (let r = 0; r < k; r++) {
        if (r === c) continue;
        const factor = a[r]![c]! / a[c]![c]!;
        for (let j = c; j <= k; j++) a[r]![j] = a[r]![j]! - factor * a[c]![j]!;
      }
    }
    const step = a.map((line, i) => line[k]! / line[i]!);
    beta = beta.map((value, i) => value + Math.max(-2, Math.min(2, step[i]!)));
    if (Math.max(...step.map(Math.abs)) < 1e-9) break;
  }
  return beta;
}
const predict = (beta: number[], row: Row): number => Math.exp(features(row).reduce((sum, value, i) => sum + value * beta[i]!, 0));
function rankCorrelation(pairs: [number, number][]): number {
  const rank = (values: number[]): number[] => {
    const out = new Array<number>(values.length);
    values.map((value, i) => [value, i] as const).sort((p, q) => p[0] - q[0]).forEach(([, i], k) => { out[i] = k; });
    return out;
  };
  const a = rank(pairs.map(pair => pair[0])), b = rank(pairs.map(pair => pair[1])), mean = (pairs.length - 1) / 2;
  let cross = 0, spread = 0;
  for (let i = 0; i < pairs.length; i++) { cross += (a[i]! - mean) * (b[i]! - mean); spread += (a[i]! - mean) ** 2; }
  return cross / spread;
}

const stored: Record<string, RacePasses> = rawDirectory ? {} : JSON.parse(readFileSync(dataFile, "utf8"));
const rows: Row[] = [];
for (const track of CIRCUIT_TRACKS) {
  const id = track.source.id;
  const grid = solverGrid(track), vehicle = track.vehiclePreset!;
  const primary = solveTrajectory(grid, vehicle);
  const state = lineState(grid, dynamicsFromVehicle(vehicle), primary.offsets);
  if (rawDirectory) {
    const passes = racePasses(rawDirectory, id, state.lapTime, state.time, grid.stepM);
    if (passes) stored[id] = passes;
  }
  const race = stored[id];
  if (!race) continue;
  const brakings = cornerBraking(grid, detectCorners(grid, track), state);
  const candidates = brakings.filter(braking => braking.zone !== null && !braking.followOn);
  const real = assignPasses(grid.lengthM, candidates.map(braking => braking.corner.apex * grid.stepM), race.positionsM);
  const line: string[] = [];
  candidates.forEach((braking, k) => {
    const result = analyzeOvertake(grid, vehicle, state, brakings, braking.corner.index, DEFAULT_OVERTAKE, primary.marginLeft, primary.marginRight);
    const gap = Number.isFinite(result.criticalGapS) ? Math.max(-0.5, result.criticalGapS) : -0.5;
    rows.push({ id, label: braking.corner.label, real: real.counts[k]!, gap, entry: braking.entrySpeedKmh / 100, drop: (braking.entrySpeedKmh - braking.minSpeedKmh) / 100 });
    line.push(`${braking.corner.label} ${gap.toFixed(2)}/${real.counts[k]}`);
  });
  console.log(`${id.padEnd(18)} ${String(race.onTrackPasses).padStart(3)} passes (${real.unassigned} at no corner) | critical gap / real: ${line.join("  ")}`);
}
if (rawDirectory) writeFileSync(dataFile, JSON.stringify(stored, null, 1).split("\n").join("\r\n") + "\r\n");

const beta = fit(rows);
const ids = [...new Set(rows.map(row => row.id))];
const held: [number, number][] = [];
for (const id of ids) {
  const partial = fit(rows.filter(row => row.id !== id));
  for (const row of rows.filter(item => item.id === id)) held.push([row.real, predict(partial, row)]);
}
console.log(`\n${rows.length} corners on ${ids.length} tracks, ${rows.reduce((sum, row) => sum + row.real, 0)} real passes`);
console.log(`PASS_MODEL = { intercept: ${beta[0]!.toFixed(2)}, criticalGap: ${beta[1]!.toFixed(2)}, entrySpeed: ${beta[2]!.toFixed(2)}, speedDrop: ${beta[3]!.toFixed(2)} }`);
console.log(`leave one track out: rank correlation ${rankCorrelation(held).toFixed(2)}, mean absolute error ${(held.reduce((sum, [y, mu]) => sum + Math.abs(y - mu), 0) / held.length).toFixed(2)} passes per corner`);
