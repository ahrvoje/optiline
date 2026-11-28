import { describe, expect, it } from "vitest";

import { BUILT_IN_TRACKS } from "@/model/catalog";
import { CIRCUIT_DATA } from "@/model/circuit-data";
import { CIRCUIT_TRACKS } from "@/model/circuits";
import { DEFAULT_VEHICLE } from "@/model/contracts";
import { evaluateProfile } from "@/optimizer/profile";
import {
  analyzeOvertake,
  assignPasses,
  cornerBraking,
  DEFAULT_OVERTAKE,
  detectCorners,
  expectedPasses,
  lineState,
  solveRealLine,
  solveSecondaryLine,
} from "@/solver/analysis";
import { dynamicsFromVehicle, LapModel, MAX_OFFSET_SLOPE } from "@/solver/lap-model";
import { hasDrivableStart, offsetBounds, solveMinTime } from "@/solver/min-time";
import { fitClosedSpline, resampleByArcLength } from "@/solver/periodic-spline";
import { gridFromOutline } from "@/solver/track-grid";
import { realLineOffsets, referenceLine, solverGrid, trackOutline } from "@/solver/track-model";
import { checkContainment, evaluateOffsetPath, LAP_AGREEMENT, sampleOffsetPath, solveTrajectory } from "@/solver/trajectory";
import type { TrackGrid } from "@/solver/track-grid";

const track = (id: string) => [...BUILT_IN_TRACKS, ...CIRCUIT_TRACKS].find(item => item.source.id === id)!;

/** Largest heading change between neighbouring segments of an offset path, degrees. */
function sharpestTurnDeg(grid: TrackGrid, offsets: ArrayLike<number>, from = 0, count = grid.count): number {
  const n = grid.count;
  const point = (i: number): [number, number] => {
    const k = ((i % n) + n) % n;
    return [grid.x[k]! - offsets[k]! * grid.ty[k]!, grid.y[k]! + offsets[k]! * grid.tx[k]!];
  };
  let worst = 0;
  for (let step = 0; step < count; step++) {
    const a = point(from + step - 1), b = point(from + step), c = point(from + step + 1);
    const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1];
    worst = Math.max(worst, Math.abs(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy)) * 180 / Math.PI);
  }
  return worst;
}
const slowest = (q: ArrayLike<number>, from: number, count: number): number => {
  let least = Infinity;
  for (let k = 0; k <= count; k++) least = Math.min(least, q[(from + k) % q.length]!);
  return Math.sqrt(least);
};

describe("periodic spline", () => {
  it("resamples a circle uniformly with exact length and curvature", () => {
    const radius = 50, count = 40;
    const x = Array.from({ length: count }, (_, i) => radius * Math.cos(2 * Math.PI * i / count));
    const y = Array.from({ length: count }, (_, i) => radius * Math.sin(2 * Math.PI * i / count));
    const samples = resampleByArcLength(fitClosedSpline(x, y), 128);
    expect(samples.lengthM).toBeCloseTo(2 * Math.PI * radius, 2);
    for (let i = 0; i < samples.count; i++) {
      expect(Math.hypot(samples.x[i]!, samples.y[i]!)).toBeCloseTo(radius, 3);
      expect(samples.kappa[i]!).toBeCloseTo(1 / radius, 4);
    }
  });
});

describe("lap model", () => {
  it("matches the display profile evaluator on the center line", () => {
    const item = track("silver-delta");
    const grid = solverGrid(item);
    const model = new LapModel(grid, dynamicsFromVehicle(DEFAULT_VEHICLE));
    const lap = model.evaluate(new Float64Array(grid.count));
    const reference = evaluateProfile(referenceLine(item), DEFAULT_VEHICLE, grid.count).lapTime;
    // The evaluator uses a conservative edge curvature, so it is slightly slower.
    expect(lap).toBeLessThanOrEqual(reference);
    expect(reference - lap).toBeLessThan(0.01 * reference);
  });
});

describe("minimum-time solver", () => {
  it("beats the former certified Silver Delta lap and passes independent checks", () => {
    const item = track("silver-delta");
    const grid = solverGrid(item);
    // The former search ran with the lab car, the default car until 2026-11-27.
    const labCar = {
      ...DEFAULT_VEHICLE, massKg: 900, lengthM: 4.8, widthM: 2, vMaxMps: 91.6667, axPlus0: 6, axMinus0: 14, ay0: 15,
      dragAreaM2: 1, downforceAreaM2: 3, powerKw: null,
    };
    const result = solveTrajectory(grid, labCar);
    expect(result.verified).toBe(true);
    expect(result.minClearanceM).toBeGreaterThanOrEqual(0);
    // Former population search: certified 26.492584 s after 263 s (review of 2026-08-18).
    expect(result.profile.lapTime).toBeLessThan(25.0);
    expect(result.profile.lapTime).toBeGreaterThan(24.5);
    // The transcription and the independent evaluator agree within 0.2 %.
    expect(Math.abs(result.solverLapTime - result.profile.lapTime)).toBeLessThan(0.002 * result.profile.lapTime);
  });

  it("converges on every lab track and improves on the center line", () => {
    for (const item of BUILT_IN_TRACKS) {
      const grid = solverGrid(item);
      const dyn = dynamicsFromVehicle(DEFAULT_VEHICLE);
      const solved = solveMinTime(grid, dyn);
      expect(solved.converged, item.source.id).toBe(true);
      const center = evaluateOffsetPath(grid, DEFAULT_VEHICLE, new Float64Array(grid.count));
      expect(solved.lapTime, item.source.id).toBeLessThan(0.95 * center.profile.lapTime);
    }
  });

  it("reaches the same optimum from different starting lines", () => {
    const item = track("azure-switchback");
    const grid = solverGrid(item), n = grid.count;
    const starts = [
      new Float64Array(n),
      Float64Array.from({ length: n }, (_, i) => 0.6 * grid.left[i]!),
      Float64Array.from({ length: n }, (_, i) => 4 * Math.sin(2 * Math.PI * 8 * i / n + 2)),
    ];
    const laps = starts.map(initialOffsets => solveTrajectory(grid, DEFAULT_VEHICLE, { initialOffsets }).profile.lapTime);
    expect(Math.abs(laps[1]! - laps[0]!)).toBeLessThan(0.003);
    expect(Math.abs(laps[2]! - laps[0]!)).toBeLessThan(0.003);
  });

  it("finds the same lap on a coarser and on a finer mesh", () => {
    const item = track("azure-switchback");
    const laps = [2, 1, 0.5].map(step => {
      const grid = gridFromOutline(trackOutline(item), step);
      const solved = solveMinTime(grid, dynamicsFromVehicle(DEFAULT_VEHICLE), { maxIterations: 1500 });
      expect(solved.converged, `step ${step}`).toBe(true);
      return solved.lapTime;
    });
    // A solver that stops near its starting line gives 37 s or more on the 0.5 m mesh.
    expect(Math.abs(laps[0]! - laps[1]!)).toBeLessThan(0.002 * laps[1]!);
    expect(Math.abs(laps[2]! - laps[1]!)).toBeLessThan(0.002 * laps[1]!);
  });

  it("keeps frozen stations and honours a corridor restriction", () => {
    const item = track("harbor-coil");
    const grid = solverGrid(item);
    const dyn = dynamicsFromVehicle(DEFAULT_VEHICLE);
    const frozen = new Uint8Array(grid.count);
    const offsetMax = new Float64Array(grid.count).fill(Infinity);
    for (let i = 0; i < 100; i++) frozen[i] = 1;
    for (let i = 300; i < 400; i++) offsetMax[i] = 1;
    const solved = solveMinTime(grid, dyn, { frozen, offsetMax });
    for (let i = 0; i < 100; i++) expect(solved.offsets[i]).toBe(0);
    for (let i = 300; i < 400; i++) expect(solved.offsets[i]!).toBeLessThan(1);
  });

  it("reports a path that leaves the track", () => {
    const item = track("silver-delta");
    const grid = solverGrid(item);
    const offsets = new Float64Array(grid.count).fill(grid.left[0]!);
    const { line, lineStation } = sampleOffsetPath(grid, offsets);
    expect(checkContainment(grid, DEFAULT_VEHICLE, line, lineStation).minClearanceM).toBeLessThan(-0.5);
  });
});

describe("steering and corridor limits", () => {
  it("keeps every path inside the turning limit of the car", () => {
    const item = track("silver-delta");
    const grid = solverGrid(item);
    // Without a set limit the turning radius is one car length.
    const free = dynamicsFromVehicle(DEFAULT_VEHICLE);
    expect(free.kappaMax).toBeCloseTo(1 / DEFAULT_VEHICLE.lengthM, 12);
    const open = solveMinTime(grid, free);
    const tightest = Math.max(...Array.from(open.model.kappa, Math.abs));
    expect(tightest).toBeLessThan(free.kappaMax);
    // A set limit replaces the default. A limit that the center line itself breaks has no start line.
    const limited = dynamicsFromVehicle({ ...DEFAULT_VEHICLE, kappaMax: 0.5 * tightest });
    expect(limited.kappaMax).toBe(0.5 * tightest);
    expect(() => solveMinTime(grid, limited)).toThrow("no drivable start line");
  });

  it("rejects a path with a sideways step", () => {
    const grid = solverGrid(track("silver-delta"));
    const model = new LapModel(grid, dynamicsFromVehicle(DEFAULT_VEHICLE));
    const offsets = new Float64Array(grid.count);
    expect(model.setPath(offsets)).toBe(true);
    offsets.fill(1.2 * MAX_OFFSET_SLOPE * grid.stepM, 200);
    expect(model.setPath(offsets)).toBe(false);
  });

  it("lets the track limit win over a corridor limit, and starts a corridor solve from a line without a step", () => {
    const grid = solverGrid(track("silver-delta"));
    const dyn = dynamicsFromVehicle(DEFAULT_VEHICLE), n = grid.count;
    const lower = new Float64Array(n), upper = new Float64Array(n);
    // A corridor that asks for a line beyond the left track limit.
    const offsetMin = new Float64Array(n).fill(-Infinity);
    for (let i = 300; i < 400; i++) offsetMin[i] = grid.left[i]! + 5;
    offsetBounds(grid, dyn, null, { offsetMin }, lower, upper);
    for (let i = 300; i < 400; i++) {
      expect(upper[i]!).toBeLessThan(grid.left[i]!);
      expect(lower[i]!).toBeLessThan(upper[i]!);
    }
    // A corridor that ends at one station puts a 3 m step into the clamped start line.
    const corridor = new Float64Array(n).fill(-Infinity);
    for (let i = 300; i < 400; i++) corridor[i] = 3;
    expect(hasDrivableStart(grid, dyn, { offsetMin: corridor })).toBe(true);
    const solved = solveMinTime(grid, dyn, { offsetMin: corridor });
    expect(solved.converged).toBe(true);
    for (let i = 300; i < 400; i++) expect(solved.offsets[i]!).toBeGreaterThan(3);
    expect(Math.max(...Array.from(solved.model.kappa, Math.abs))).toBeLessThan(dyn.kappaMax);
    expect(sharpestTurnDeg(grid, solved.offsets)).toBeLessThan(2 * sharpestTurnDeg(grid, solveMinTime(grid, dyn).offsets));
  });

  it("gives inside and attack lines on the lab tracks that turn like the optimal line and never crawl", () => {
    for (const id of ["emerald-crown", "crimson-mesa", "harbor-coil"]) {
      const item = track(id);
      const grid = solverGrid(item), n = grid.count, dyn = dynamicsFromVehicle(DEFAULT_VEHICLE);
      const primary = solveTrajectory(grid, DEFAULT_VEHICLE);
      const state = lineState(grid, dyn, primary.offsets);
      const brakings = cornerBraking(grid, detectCorners(grid, item), state);
      const turn = sharpestTurnDeg(grid, primary.offsets);
      const secondary = solveSecondaryLine(grid, DEFAULT_VEHICLE, state, brakings, DEFAULT_OVERTAKE, primary.marginLeft, primary.marginRight);
      expect(secondary.trajectory.verified, id).toBe(true);
      expect(Math.abs(secondary.trajectory.profile.lapTime - secondary.trajectory.solverLapTime), id)
        .toBeLessThan(LAP_AGREEMENT * secondary.trajectory.profile.lapTime);
      expect(sharpestTurnDeg(grid, secondary.trajectory.offsets), id).toBeLessThan(2 * turn);
      expect(slowest(secondary.state.q, 0, n - 1), id).toBeGreaterThan(0.75 * slowest(state.q, 0, n - 1));
      for (const braking of brakings.filter(entry => entry.zone !== null && !entry.followOn)) {
        const attempt = analyzeOvertake(
          grid, DEFAULT_VEHICLE, state, brakings, braking.corner.index, DEFAULT_OVERTAKE, primary.marginLeft, primary.marginRight,
        );
        // A corner without a drivable lane for a second car has no attempt.
        if (attempt.equalCars === null) continue;
        const count = ((attempt.windowEnd - attempt.windowStart) % n + n) % n;
        const label = `${id} ${braking.corner.label}`;
        expect(sharpestTurnDeg(grid, attempt.equalCars.offsets, attempt.windowStart, count), label).toBeLessThan(2 * turn);
        expect(slowest(attempt.equalCars.state.q, attempt.windowStart, count), label)
          .toBeGreaterThan(0.6 * slowest(state.q, attempt.windowStart, count));
      }
    }
  }, 120_000);
});

describe("circuits", () => {
  it("carries every circuit near its official lap length with a usable turn list", () => {
    expect(CIRCUIT_DATA.length).toBe(CIRCUIT_TRACKS.length);
    CIRCUIT_DATA.forEach((data, index) => {
      const item = CIRCUIT_TRACKS[index]!;
      expect(Math.abs(item.lapLengthM - data.officialLengthM), data.id).toBeLessThan(0.012 * data.officialLengthM);
      expect(data.corners.length, data.id).toBeGreaterThanOrEqual(data.turns - 3);
      expect(data.gripFactor, data.id).toBeGreaterThan(0.7);
      expect(data.gripFactor, data.id).toBeLessThan(1.15);
      for (let i = 0; i < data.x.length; i++) {
        expect(data.left[i]! + data.right[i]!, data.id).toBeGreaterThan(6);
      }
    });
    expect(new Set(CIRCUIT_DATA.map(data => data.id)).size).toBe(CIRCUIT_DATA.length);
  });

  it("reproduces the 2026 Madring pole lap within 1 % and finds its braking corners", () => {
    const item = track("madring");
    const grid = solverGrid(item), vehicle = item.vehiclePreset!;
    const result = solveTrajectory(grid, vehicle);
    expect(result.verified).toBe(true);
    expect(Math.abs(result.profile.lapTime - 91.824)).toBeLessThan(0.92);
    const state = lineState(grid, dynamicsFromVehicle(vehicle), result.offsets);
    const corners = detectCorners(grid, item);
    const brakings = cornerBraking(grid, corners, state);
    const labels = corners.map(corner => corner.label);
    for (const label of ["T1", "T7", "T13", "T17", "T20", "T22"]) expect(labels).toContain(label);
    // Every braking zone belongs to exactly one corner.
    const zones = brakings.map(braking => braking.zone).filter(zone => zone !== null);
    expect(new Set(zones).size).toBe(zones.length);
    expect(zones.length).toBeGreaterThanOrEqual(8);

    // The longest straight ends in Turn 5: braking starts under lateral load. The zone belongs
    // to Turn 5 or to the long kink that leads into it.
    const turn5 = brakings.find(braking => braking.corner.label === "T5")!;
    const intoTurn5 = brakings.find(braking => braking.zone !== null &&
      Math.abs(braking.corner.apex - turn5.corner.apex) * grid.stepM < 60)!;
    expect(intoTurn5.lateralUseAtOnset).toBeGreaterThan(0.4);
    // Turn 10: an equal car cannot get alongside from a 0.3 s gap; a faster car is needed.
    const turn10 = brakings.find(braking => braking.corner.label === "T10")!;
    const attempt = analyzeOvertake(
      grid, vehicle, state, brakings, turn10.corner.index, DEFAULT_OVERTAKE,
      result.marginLeft, result.marginRight,
    );
    expect(attempt.equalCars!.converged).toBe(true);
    expect(attempt.criticalGapS).toBeLessThan(DEFAULT_OVERTAKE.gapS);
    expect(attempt.requiredAdvantage).toBeGreaterThan(0);

    // Real 2026 race: 19 on-track passes, and no corner with 10 or more.
    const candidates = brakings.filter(braking => braking.zone !== null && !braking.followOn);
    const positions = item.outline!.racePassesM!;
    const real = assignPasses(grid.lengthM, candidates.map(braking => braking.corner.apex * grid.stepM), positions);
    expect(positions.length).toBe(19);
    expect(real.unassigned).toBeLessThanOrEqual(2);
    expect(Math.max(...real.counts)).toBeLessThan(10);
    expect(real.counts[candidates.findIndex(braking => braking.corner.label === "T1")]).toBeGreaterThanOrEqual(4);
  }, 60_000);

  it("counts the real Spa passes at Les Combes and the Bus Stop", () => {
    const item = track("spa-francorchamps");
    const grid = solverGrid(item), vehicle = item.vehiclePreset!;
    const result = solveTrajectory(grid, vehicle);
    const state = lineState(grid, dynamicsFromVehicle(vehicle), result.offsets);
    const candidates = cornerBraking(grid, detectCorners(grid, item), state)
      .filter(braking => braking.zone !== null && !braking.followOn);
    const real = assignPasses(grid.lengthM, candidates.map(braking => braking.corner.apex * grid.stepM), item.outline!.racePassesM!);
    const at = (label: string): number => real.counts[candidates.findIndex(braking => braking.corner.label === label)]!;
    expect(at("T5")).toBeGreaterThanOrEqual(20);
    expect(at("T18-19")).toBeGreaterThanOrEqual(8);
    expect(at("T14")).toBeLessThan(3);
  }, 60_000);
});

describe("real line as a run line", () => {
  it("gives a verified lap of the model car within the tolerance of the real line", () => {
    for (const [id, toleranceM] of [["hungaroring", 0.5], ["melbourne", 1]] as const) {
      const item = track(id);
      const grid = solverGrid(item), vehicle = item.vehiclePreset!, real = realLineOffsets(item)!;
      expect(real.length).toBe(grid.count);
      const optimal = solveTrajectory(grid, vehicle);
      const run = solveRealLine(grid, vehicle, real, optimal.offsets)!;
      expect(run.toleranceM, id).toBe(toleranceM);
      expect(run.trajectory.verified, id).toBe(true);
      // The track limits hold where the real line is outside them.
      const low = new Float64Array(grid.count), high = new Float64Array(grid.count);
      offsetBounds(grid, dynamicsFromVehicle(vehicle), null, {}, low, high);
      for (let i = 0; i < grid.count; i++) {
        const centre = Math.min(high[i]!, Math.max(low[i]!, real[i]!));
        expect(Math.abs(run.trajectory.offsets[i]! - centre), id).toBeLessThanOrEqual(toleranceM + 0.02);
      }
      // The real line costs lap time in the model, but far less than the same line driven point by point.
      expect(run.trajectory.profile.lapTime, id).toBeGreaterThan(optimal.profile.lapTime);
      expect(run.trajectory.profile.lapTime, id).toBeLessThan(1.06 * optimal.profile.lapTime);
      expect(evaluateOffsetPath(grid, vehicle, real).profile.lapTime, id).toBeGreaterThan(1.3 * optimal.profile.lapTime);
    }
  }, 60_000);

  it("has no real line on a track without position data", () => {
    expect(realLineOffsets(track("azure-switchback"))).toBeNull();
    expect(realLineOffsets(track("sakhir"))).toBeNull();
  });
});

describe("calibrated pass expectation", () => {
  it("grows with the approach speed and the speed drop", () => {
    const base = expectedPasses(0.3, 280, 120);
    expect(expectedPasses(0.3, 320, 120)).toBeGreaterThan(base);
    expect(expectedPasses(0.3, 280, 80)).toBeGreaterThan(base);
    // A corner without room for a second car counts as a critical gap of -0.5 s.
    expect(expectedPasses(-Infinity, 280, 120)).toBeCloseTo(expectedPasses(-0.5, 280, 120), 12);
    // Les Combes class: fast approach, heavy braking, large gap.
    expect(expectedPasses(0.72, 330, 157)).toBeGreaterThan(10);
    // Slow, short approach.
    expect(expectedPasses(0.1, 170, 150)).toBeLessThan(1);
  });

  it("assigns a pass to the next corner ahead, also across the timing line", () => {
    // 4800 m is 300 m before the first apex across the line; 150 m is 50 m past it; 3000 m has no apex within reach.
    const real = assignPasses(5000, [100, 2500, 4500], [4800, 50, 150, 2000, 3000, 4450]);
    expect(real.counts).toEqual([3, 1, 1]);
    expect(real.unassigned).toBe(1);
  });
});
