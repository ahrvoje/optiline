/** Solver worker: minimum-time trajectory, secondary line, and overtake analysis. */
import type { CompiledTrackJson, VehicleSettings } from "@/model/contracts";
import {
  analyzeOvertake,
  assignPasses,
  BRAKING_THRESHOLD,
  cornerBraking,
  detectCorners,
  expectedPasses,
  lineState,
  solveRealLine,
  solveSecondaryLine,
  type CornerBraking,
  type LineState,
} from "@/solver/analysis";
import { dynamicsFromVehicle } from "@/solver/lap-model";
import { overtakeDemoData } from "@/solver/overtake-demo";
import type { CornerMessage, SolverCommand, SolverEvent, TrajectoryMessage } from "@/solver/protocol";
import { realLineOffsets, solverGrid } from "@/solver/track-model";
import type { TrackGrid } from "@/solver/track-grid";
import { evaluateOffsetPath, sampleOffsetPath, solveTrajectory, type Trajectory } from "@/solver/trajectory";

let track: CompiledTrackJson | null = null;
let vehicle: VehicleSettings | null = null;
let grid: TrackGrid | null = null;
let primary: Trajectory | null = null;
let primaryState: LineState | null = null;
let brakings: CornerBraking[] = [];

function post(event: SolverEvent, transfer: Transferable[] = []): void {
  (self as unknown as Worker).postMessage(event, transfer);
}

type Evaluated = Pick<Trajectory, "line" | "lineStation" | "profile" | "minClearanceM">;

function pack(
  evaluated: Evaluated,
  stats: { solverLapTime: number; iterations: number; solveMs: number; verified: boolean },
): { message: TrajectoryMessage; transfer: Transferable[] } {
  const nodes = evaluated.profile.nodes;
  const count = nodes.length;
  const profileNodes = new Float64Array(7 * count);
  const drag = vehicle!.airDensity * vehicle!.dragAreaM2 / (2 * vehicle!.massKg);
  const ranges: number[] = [];
  let open = -1;
  for (let i = 0; i < count; i++) {
    const node = nodes[i]!;
    profileNodes.set([
      node.parameter, node.distance, node.time, node.q, node.acceleration, node.curvature, node.stability,
    ], 7 * i);
    const braking = -(node.acceleration + drag * node.q) > BRAKING_THRESHOLD;
    if (braking && open < 0) open = i;
    if (!braking && open >= 0) { ranges.push(open, i); open = -1; }
  }
  if (open >= 0) ranges.push(open, count - 1);
  // Profile node i sits at dense sample i * (samples / count).
  const samples = evaluated.line.samples.length / 5;
  const scale = samples / count;
  const brakingRanges = Uint32Array.from(ranges, index => Math.round(index * scale));
  const trackDistance = Float64Array.from(evaluated.lineStation, station => station * grid!.stepM);
  const pathSamples = evaluated.line.samples.slice();
  return {
    message: {
      lapTime: evaluated.profile.lapTime,
      lineLengthM: evaluated.profile.lineLength,
      minClearanceM: evaluated.minClearanceM,
      verified: stats.verified,
      solverLapTime: stats.solverLapTime,
      iterations: stats.iterations,
      solveMs: stats.solveMs,
      pathSamples,
      profileNodes,
      trackDistance,
      brakingRanges,
    },
    transfer: [pathSamples.buffer, profileNodes.buffer, trackDistance.buffer, brakingRanges.buffer],
  };
}

function cornerMessages(): CornerMessage[] {
  // Real passes of the 2026 race, counted at the corners that the analysis covers.
  const candidates = brakings.filter(braking => braking.zone !== null && !braking.followOn);
  const positions = track!.outline?.racePassesM ?? null;
  const real = positions === null ? null :
    assignPasses(grid!.lengthM, candidates.map(braking => braking.corner.apex * grid!.stepM), positions).counts;
  return brakings.map(braking => {
    const corner = braking.corner;
    const candidate = candidates.indexOf(braking);
    return {
      index: corner.index, label: corner.label, name: corner.name, direction: corner.direction,
      start: corner.start, end: corner.end, apex: corner.apex,
      angleDeg: corner.angleDeg, minRadiusM: corner.minRadiusM,
      hasBraking: braking.zone !== null,
      followOn: braking.followOn,
      entrySpeedKmh: braking.entrySpeedKmh, minSpeedKmh: braking.minSpeedKmh,
      brakingBeforeM: braking.brakingBeforeM, brakingInsideM: braking.brakingInsideM,
      lateralUseAtOnset: braking.lateralUseAtOnset, lateralUseMean: braking.lateralUseMean,
      realPasses: real === null || candidate < 0 ? null : real[candidate]!,
    };
  });
}

function handle(command: SolverCommand): void {
  if (command.type === "init") {
    track = command.track;
    vehicle = command.vehicle;
    grid = solverGrid(track);
    primary = null;
    primaryState = null;
    brakings = [];
    return;
  }
  if (track === null || vehicle === null || grid === null) throw new Error("solver worker is not initialized");
  if (command.type === "baseline") {
    const started = performance.now();
    const evaluated = evaluateOffsetPath(grid, vehicle, new Float64Array(grid.count));
    const packed = pack(evaluated, {
      solverLapTime: evaluated.profile.lapTime, iterations: 0, solveMs: performance.now() - started,
      verified: evaluated.minClearanceM >= 0,
    });
    post({ type: "baseline", id: command.id, trajectory: packed.message }, packed.transfer);
  } else if (command.type === "optimize") {
    let lastPost = 0, lastPath = 0;
    primary = solveTrajectory(grid, vehicle, {
      onProgress: state => {
        const now = performance.now();
        if (now - lastPost < 60) return;
        lastPost = now;
        let path: Float64Array | null = null;
        if (now - lastPath > 240) {
          lastPath = now;
          path = sampleOffsetPath(grid!, state.offsets, 2048).line.samples;
        }
        post({
          type: "progress", id: command.id, iteration: state.iteration, lapTime: state.lapTime, path,
        }, path ? [path.buffer] : []);
      },
    });
    primaryState = lineState(grid, dynamicsFromVehicle(vehicle), primary.offsets);
    brakings = cornerBraking(grid, detectCorners(grid, track), primaryState);
    const packed = pack(primary, primary);
    post({
      type: "optimized", id: command.id, trajectory: packed.message, corners: cornerMessages(),
      stepM: grid.stepM,
    }, packed.transfer);
  } else if (primary === null || primaryState === null) {
    throw new Error("optimize the track before running an analysis");
  } else if (command.type === "secondary") {
    const secondary = solveSecondaryLine(
      grid, vehicle, primaryState, brakings, command.settings, primary.marginLeft, primary.marginRight,
    );
    const packed = pack(secondary.trajectory, secondary.trajectory);
    post({ type: "secondary", id: command.id, trajectory: packed.message }, packed.transfer);
  } else if (command.type === "real") {
    const real = realLineOffsets(track);
    const solved = real === null ? null : solveRealLine(grid, vehicle, real, primary.offsets);
    const packed = solved === null ? null : pack(solved.trajectory, solved.trajectory);
    post({
      type: "real", id: command.id,
      run: packed === null ? null : { trajectory: packed.message, toleranceM: solved!.toleranceM },
    }, packed?.transfer ?? []);
  } else {
    command.corners.forEach((cornerIndex, position) => {
      const result = analyzeOvertake(
        grid!, vehicle!, primaryState!, brakings, cornerIndex, command.settings,
        primary!.marginLeft, primary!.marginRight,
        (done, total) => post({ type: "overtakeProgress", id: command.id, cornerIndex, done, total }),
      );
      // The drawn attack line and the demonstration both show the equal-car attempt.
      const attempt = result.equalCars;
      const attackerPath = attempt ? sampleOffsetPath(grid!, attempt.offsets, 4096).line.samples : null;
      const demo = overtakeDemoData(grid!, primaryState!, result, command.settings.claimLagM);
      post({
        type: "overtake",
        id: command.id,
        remaining: command.corners.length - 1 - position,
        result: {
          cornerIndex,
          side: result.zone.side,
          zoneStart: result.zone.range?.start ?? -1,
          zoneEnd: result.zone.range?.end ?? -1,
          sharedBrakingM: result.zone.sharedBrakingM,
          windowStart: result.windowStart,
          windowEnd: result.windowEnd,
          criticalGapS: result.criticalGapS,
          requiredAdvantage: result.requiredAdvantage,
          requiredLapGainS: result.requiredLapGainS,
          expectedPasses: expectedPasses(result.criticalGapS, result.braking.entrySpeedKmh, result.braking.minSpeedKmh),
          attackerPath,
          demo,
        },
      }, [...(attackerPath ? [attackerPath.buffer] : []), ...(demo ? [demo.leader.buffer, demo.attacker.buffer] : [])]);
    });
  }
}

self.addEventListener("message", (event: MessageEvent<SolverCommand>) => {
  const command = event.data;
  try {
    handle(command);
  } catch (error) {
    post({
      type: "error",
      id: command.type === "init" ? 0 : command.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
});
