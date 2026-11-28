import { describe, expect, it } from "vitest";

import { CIRCUIT_TRACKS } from "@/model/circuits";
import { rectangleCorners } from "@/renderer/vehicle-draw";
import { analyzeOvertake, cornerBraking, DEFAULT_OVERTAKE, detectCorners, lineState } from "@/solver/analysis";
import { dynamicsFromVehicle } from "@/solver/lap-model";
import {
  demoCriticalGap,
  demoExamples,
  demoMinimumGap,
  demoPose,
  FOLLOW_GAP_M,
  overtakeDemoData,
  simulateDemo,
  type DemoRun,
  type OvertakeDemoData,
} from "@/solver/overtake-demo";
import { solverGrid } from "@/solver/track-model";
import { solveTrajectory } from "@/solver/trajectory";

const CAR = { lengthM: 5, widthM: 2 };

/** Separating-axis test for two rectangles given as four x,y corners. */
function rectanglesOverlap(a: Float64Array, b: Float64Array): boolean {
  for (const shape of [a, b]) {
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4, nx = shape[2 * j + 1]! - shape[2 * i + 1]!, ny = shape[2 * i]! - shape[2 * j]!;
      let minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
      for (let k = 0; k < 4; k++) {
        const pa = a[2 * k]! * nx + a[2 * k + 1]! * ny, pb = b[2 * k]! * nx + b[2 * k + 1]! * ny;
        minA = Math.min(minA, pa); maxA = Math.max(maxA, pa); minB = Math.min(minB, pb); maxB = Math.max(maxB, pb);
      }
      if (maxA < minB || maxB < minA) return false;
    }
  }
  return true;
}

/** Frames of the loop in which the two car rectangles touch. */
function contactFrames(data: OvertakeDemoData, run: DemoRun, car: { lengthM: number; widthM: number }): number {
  let contacts = 0;
  for (let time = run.startS; time <= run.endS; time += 0.01) {
    const leader = demoPose(data.leader, run.leaderTime, time), attacker = demoPose(data.attacker, run.attackerTime, time);
    if (leader && attacker && rectanglesOverlap(
      rectangleCorners(leader, car.lengthM, car.widthM), rectangleCorners(attacker, car.lengthM, car.widthM),
    )) contacts++;
  }
  return contacts;
}

/** Smallest distance between the car centers while `behind` is at stations from..to. */
function closestFollow(
  data: OvertakeDemoData, run: DemoRun, behind: "leader" | "attacker", from: number, to: number,
): number {
  const [own, ownTimes, other, otherTimes] = behind === "leader" ?
    [data.leader, run.leaderTime, data.attacker, run.attackerTime] :
    [data.attacker, run.attackerTime, data.leader, run.leaderTime];
  let closest = Infinity;
  for (let k = from; k <= to; k++) {
    const ahead = demoPose(other, otherTimes, ownTimes[k]!);
    if (ahead) closest = Math.min(closest, Math.hypot(ahead.x - own[3 * k]!, ahead.y - own[3 * k + 1]!));
  }
  return closest;
}

/**
 * Straight road, 2 m stations. The leader holds y = 0 at 50 m/s. The attacker
 * moves to y = 2.5 between stations 30 and 40, holds it to the squeeze point
 * at station 70, and is back at y = 0 at station 80. It drives 55 m/s to the
 * squeeze point and 45 m/s after it.
 */
function straightRoad(): OvertakeDemoData {
  const count = 121, stepM = 2;
  const leader = new Float64Array(3 * count), attacker = new Float64Array(3 * count);
  let attackerTime = 0;
  for (let k = 0; k < count; k++) {
    const side = k <= 30 ? 0 : k < 40 ? 2.5 * (k - 30) / 10 : k <= 70 ? 2.5 : k < 80 ? 2.5 * (80 - k) / 10 : 0;
    if (k > 0) attackerTime += stepM / (k <= 70 ? 55 : 45);
    leader.set([stepM * k, 0, stepM * k / 50], 3 * k);
    attacker.set([stepM * k, side, attackerTime], 3 * k);
  }
  return { stepM, leader, attacker, onset: 50, squeeze: 70, cornerEnd: 90, startSpeedMps: 50, claimAllowanceS: 0.03 };
}

describe("overtake demonstration rules", () => {
  it("derives the critical gap and the closest start from the data", () => {
    const data = straightRoad();
    // Leader at the squeeze point: 140 m / 50 m/s = 2.8 s; attacker on its own: 140 m / 55 m/s.
    expect(demoCriticalGap(data)).toBeCloseTo(2.8 + 0.03 - 140 / 55, 9);
    expect(demoMinimumGap(data, CAR.lengthM)).toBeCloseTo((CAR.lengthM + FOLLOW_GAP_M) / 50, 12);
    const examples = demoExamples(data, CAR.lengthM);
    expect(examples.map(example => example.id)).toEqual(["pass", "short"]);
    expect(examples[0]!.gapS).toBeLessThan(demoCriticalGap(data));
    expect(examples[1]!.gapS).toBeGreaterThan(demoCriticalGap(data));
  });

  it("holds the attacker behind until the paths are apart, then lets it pass, and makes the leader give way", () => {
    const data = straightRoad();
    const gapS = demoMinimumGap(data, CAR.lengthM);
    const run = simulateDemo(data, gapS, CAR);
    expect(run.passed).toBe(true);
    const follow = (CAR.lengthM + FOLLOW_GAP_M) / data.stepM;
    // On the shared line the attacker is never closer than the follow distance, although it is faster.
    for (let k = 0; k <= 30; k++) {
      expect(run.attackerTime[k]!).toBeGreaterThanOrEqual(run.leaderTime[k + follow]! - 1e-9);
    }
    // After the squeeze point the leader is the car behind: its center stays a car length plus the follow gap away.
    expect(run.leaderTime[70]!).toBeGreaterThan(run.attackerTime[70]!);
    expect(closestFollow(data, run, "leader", 70, 120)).toBeGreaterThanOrEqual(CAR.lengthM + FOLLOW_GAP_M - 0.01);
    expect(contactFrames(data, run, CAR)).toBe(0);
    // No car goes back in time, and no car is faster than on its own.
    for (let k = 1; k < 121; k++) {
      expect(run.leaderTime[k]! - run.leaderTime[k - 1]!).toBeGreaterThanOrEqual(data.stepM / 50 - 1e-12);
      expect(run.attackerTime[k]! - run.attackerTime[k - 1]!).toBeGreaterThanOrEqual(data.stepM / 55 - 1e-12);
    }
  });

  it("makes the attacker fall in behind when it starts too far back", () => {
    const data = straightRoad();
    const run = simulateDemo(data, demoCriticalGap(data) + 0.15, CAR);
    expect(run.passed).toBe(false);
    // The leader is not disturbed.
    for (let k = 0; k < 121; k++) expect(run.leaderTime[k]!).toBeCloseTo(data.stepM * k / 50, 12);
    expect(run.attackerTime[70]!).toBeGreaterThan(run.leaderTime[70]!);
    expect(closestFollow(data, run, "attacker", 70, 120)).toBeGreaterThanOrEqual(CAR.lengthM + FOLLOW_GAP_M - 0.01);
    expect(contactFrames(data, run, CAR)).toBe(0);
  });

  it("places a car between stations and hides it outside its time window", () => {
    const data = straightRoad();
    const times = Float64Array.from({ length: 121 }, (_, k) => data.stepM * k / 50);
    const pose = demoPose(data.leader, times, 0.05)!;
    expect(pose.x).toBeCloseTo(2.5, 9);
    expect(pose.y).toBe(0);
    expect([pose.tx, pose.ty]).toEqual([1, 0]);
    expect(demoPose(data.leader, times, -0.01)).toBeNull();
    expect(demoPose(data.leader, times, times[120]! + 0.01)).toBeNull();
  });
});

describe("overtake demonstration on circuits", () => {
  const circuit = (id: string) => {
    const item = CIRCUIT_TRACKS.find(track => track.source.id === id)!;
    const grid = solverGrid(item), vehicle = item.vehiclePreset!;
    const result = solveTrajectory(grid, vehicle);
    const state = lineState(grid, dynamicsFromVehicle(vehicle), result.offsets);
    const brakings = cornerBraking(grid, detectCorners(grid, item), state);
    const demo = (label: string) => {
      const braking = brakings.find(entry => entry.corner.label === label)!;
      const analysis = analyzeOvertake(
        grid, vehicle, state, brakings, braking.corner.index, DEFAULT_OVERTAKE, result.marginLeft, result.marginRight,
      );
      return { analysis, data: overtakeDemoData(grid, state, analysis, DEFAULT_OVERTAKE.claimLagM)! };
    };
    return { vehicle, demo };
  };

  it("shows a pass and a failed attempt at Les Combes without contact between the cars", () => {
    const { vehicle, demo } = circuit("spa-francorchamps");
    const { analysis, data } = demo("T5");
    // The demonstration and the analysis use the same pass criterion.
    expect(demoCriticalGap(data)).toBeCloseTo(analysis.criticalGapS, 9);
    const examples = demoExamples(data, vehicle.lengthM);
    expect(examples.map(example => example.id)).toEqual(["pass", "short"]);
    const [pass, short] = examples.map(example => simulateDemo(data, example.gapS, vehicle));
    expect(pass!.passed).toBe(true);
    expect(short!.passed).toBe(false);
    for (const run of [pass!, short!]) {
      expect(contactFrames(data, run, vehicle)).toBe(0);
      expect(run.endS - run.startS).toBeGreaterThan(5);
      expect(run.endS - run.startS).toBeLessThan(30);
      // The car that owns the corner leaves the loop first.
      const attackerFirst = run.attackerTime[run.last]! < run.leaderTime[run.last]!;
      expect(attackerFirst).toBe(run.passed);
    }
  }, 60_000);

  it("offers no pass at Madring Turn 10 and keeps the cars apart in tight corners", () => {
    const { vehicle, demo } = circuit("madring");
    const turn10 = demo("T10");
    // The critical gap is below the nose-to-tail gap: an equal car cannot start close enough.
    expect(demoCriticalGap(turn10.data)).toBeLessThan(demoMinimumGap(turn10.data, vehicle.lengthM));
    const examples = demoExamples(turn10.data, vehicle.lengthM);
    expect(examples.map(example => example.id)).toEqual(["short"]);
    const run = simulateDemo(turn10.data, examples[0]!.gapS, vehicle);
    expect(run.passed).toBe(false);
    expect(contactFrames(turn10.data, run, vehicle)).toBe(0);
    // Turn 1 is a tight corner, where stations lie close together on the inside.
    const turn1 = demo("T1");
    for (const example of demoExamples(turn1.data, vehicle.lengthM)) {
      const attempt = simulateDemo(turn1.data, example.gapS, vehicle);
      expect(attempt.passed).toBe(example.id === "pass");
      expect(contactFrames(turn1.data, attempt, vehicle)).toBe(0);
    }
  }, 60_000);
});
