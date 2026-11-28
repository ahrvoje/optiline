/**
 * Corner, braking-zone, secondary-line, and overtake analysis.
 *
 * Definitions used throughout:
 * - A corner is a run of track stations where the reference line turns one
 *   way with a radius below `CORNER_RADIUS_M`.
 * - A braking zone is a run of stations where the tire force on a line points
 *   backward by more than `BRAKING_THRESHOLD`.
 * - The side-by-side zone of a corner is the stretch before its apex where a
 *   second car fits between the primary line and the chosen track edge. It
 *   ends at the squeeze point: the last station where the second car still
 *   has room to turn away from that edge within its lateral grip.
 * - The secondary line is the fastest lap of a car that must stay on the
 *   inside of the primary line in every side-by-side zone.
 * - An overtake at a corner succeeds if the attacker, starting a set time gap
 *   behind on the primary line, is alongside the leader at the squeeze point.
 */
import type { CompiledTrackJson, VehicleSettings } from "@/model/contracts";
import { dynamicsFromVehicle, LapModel, type Dynamics } from "@/solver/lap-model";
import { hasDrivableStart, offsetBounds, solveMinTime, type MinTimeResult } from "@/solver/min-time";
import type { TrackGrid } from "@/solver/track-grid";
import { solveTrajectory, type Trajectory } from "@/solver/trajectory";

export const CORNER_RADIUS_M = 400;
/** Backward tire force per unit mass that counts as braking, m/s^2. */
export const BRAKING_THRESHOLD = 2;

export interface Corner {
  index: number;
  /** "T5", or "T10-11" when the run covers several numbered turns. */
  label: string;
  name: string;
  direction: "L" | "R";
  /** First and last station of the run, and the station of tightest radius. */
  start: number;
  end: number;
  apex: number;
  angleDeg: number;
  minRadiusM: number;
}

/** Station interval [start, end] in driving order; end may wrap past the lap end. */
export interface StationRange { start: number; end: number; }

const wrap = (index: number, count: number): number => ((index % count) + count) % count;
/** Forward distance in stations from a to b. */
const ahead = (a: number, b: number, count: number): number => wrap(b - a, count);

export function detectCorners(grid: TrackGrid, track: CompiledTrackJson | null): Corner[] {
  const n = grid.count;
  const limit = 1 / CORNER_RADIUS_M;
  const sign = (i: number): number => Math.abs(grid.kappa[i]!) < limit ? 0 : grid.kappa[i]! > 0 ? 1 : -1;
  // Start the scan at a straight station so no run wraps around the scan origin.
  let origin = 0;
  while (origin < n && sign(origin) !== 0) origin++;
  if (origin === n) origin = 0;
  const runs: { start: number; end: number; sign: number }[] = [];
  for (let step = 0; step < n; step++) {
    const i = (origin + step) % n;
    const s = sign(i);
    if (s === 0) continue;
    const last = runs[runs.length - 1];
    const gapM = last ? ahead(last.end, i, n) * grid.stepM : Infinity;
    if (last && last.sign === s && gapM <= 12) last.end = i;
    else runs.push({ start: i, end: i, sign: s });
  }
  const corners: Corner[] = [];
  for (const run of runs) {
    let angle = 0, apex = run.start, tightest = 0;
    for (let i = run.start; ; i = (i + 1) % n) {
      angle += grid.kappa[i]! * grid.stepM;
      if (Math.abs(grid.kappa[i]!) > tightest) { tightest = Math.abs(grid.kappa[i]!); apex = i; }
      if (i === run.end) break;
    }
    if (Math.abs(angle) < 8 * Math.PI / 180) continue;
    corners.push({
      index: 0,
      label: "",
      name: "",
      direction: run.sign > 0 ? "L" : "R",
      start: run.start,
      end: run.end,
      apex,
      angleDeg: Math.abs(angle) * 180 / Math.PI,
      minRadiusM: 1 / tightest,
    });
  }
  corners.sort((a, b) => a.start - b.start);
  // Each official turn number goes to the nearest detected corner within 80 m.
  const official = track?.outline?.corners ?? [];
  const numbers: number[][] = corners.map(() => []);
  const names: string[][] = corners.map(() => []);
  for (const turn of official) {
    const station = wrap(Math.round(turn.distanceM / grid.stepM), n);
    let best = -1, bestDistance = 80 / grid.stepM;
    corners.forEach((corner, index) => {
      const inside = ahead(corner.start, station, n) <= ahead(corner.start, corner.end, n);
      const distance = inside ? 0 : Math.min(ahead(station, corner.start, n), ahead(corner.end, station, n));
      if (distance < bestDistance) { bestDistance = distance; best = index; }
    });
    if (best >= 0) {
      numbers[best]!.push(turn.number);
      if (turn.name && !names[best]!.includes(turn.name)) names[best]!.push(turn.name);
    }
  }
  corners.forEach((corner, index) => {
    corner.index = index;
    const list = numbers[index]!;
    corner.name = names[index]!.join(" / ");
    corner.label = official.length === 0 ? `T${index + 1}` :
      list.length === 0 ? `kink ${Math.round(corner.apex * grid.stepM)} m` :
      list.length === 1 ? `T${list[0]}` : `T${list[0]}-${list[list.length - 1]}`;
  });
  return corners;
}

/** Speed state of one line on the solver grid. */
export interface LineState {
  offsets: Float64Array;
  /** Squared speed and elapsed time at each station (time has count + 1 entries). */
  q: Float64Array;
  time: Float64Array;
  kappa: Float64Array;
  lapTime: number;
  /** Backward-positive tire force per unit mass on each segment. */
  braking: Float64Array;
  /** Lateral share of the friction limit at each station, 0..1. */
  lateralUse: Float64Array;
}

export function lineState(
  grid: TrackGrid,
  dyn: Dynamics,
  offsets: ArrayLike<number>,
  options: { dragScale?: Float64Array | null; speedLimit?: ArrayLike<number> | null } = {},
): LineState {
  const model = new LapModel(grid, dyn, options);
  const lapTime = model.evaluate(offsets);
  if (!Number.isFinite(lapTime)) throw new Error("line is not drivable");
  const n = grid.count;
  const braking = new Float64Array(n), lateralUse = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const next = i + 1 === n ? 0 : i + 1;
    const mean = 0.5 * (model.q[i]! + model.q[next]!);
    const drag = dyn.drag * (options.dragScale?.[i] ?? 1);
    braking[i] = -((model.q[next]! - model.q[i]!) / (2 * model.length[i]!) + drag * mean);
    lateralUse[i] = Math.abs(model.q[i]! * model.kappa[i]!) /
      (dyn.ay * (1 + dyn.downforce * model.q[i]!));
  }
  return {
    offsets: Float64Array.from(offsets),
    q: model.q.slice(),
    time: model.stationTimes(),
    kappa: model.kappa.slice(),
    lapTime,
    braking,
    lateralUse,
  };
}

/** Maximal runs of braking segments, at least 10 m long, gaps of 6 m bridged. */
export function brakingZones(grid: TrackGrid, state: LineState): StationRange[] {
  const n = grid.count;
  const on = (i: number): boolean => state.braking[i]! > BRAKING_THRESHOLD;
  let origin = 0;
  while (origin < n && on(origin)) origin++;
  if (origin === n) return [];
  const zones: StationRange[] = [];
  for (let step = 0; step < n; step++) {
    const i = (origin + step) % n;
    if (!on(i)) continue;
    const last = zones[zones.length - 1];
    if (last && ahead(last.end, i, n) * grid.stepM <= 6) last.end = i;
    else zones.push({ start: i, end: i });
  }
  return zones.filter(zone => (ahead(zone.start, zone.end, n) + 1) * grid.stepM >= 10);
}

export interface CornerBraking {
  corner: Corner;
  /** Braking zone that ends in or just before the corner; null if the corner is flat. */
  zone: StationRange | null;
  entrySpeedKmh: number;
  minSpeedKmh: number;
  /** Braking distance driven before the corner starts, and inside the corner. */
  brakingBeforeM: number;
  brakingInsideM: number;
  /** Lateral share of the friction limit at brake onset and averaged over the zone. */
  lateralUseAtOnset: number;
  lateralUseMean: number;
  /** True if braking starts within 30 m after the end of another braked corner (chicane exit). */
  followOn: boolean;
}

/** Match braking zones to corners and measure how much braking is done while turning. */
export function cornerBraking(
  grid: TrackGrid,
  corners: Corner[],
  state: LineState,
  zones: StationRange[] = brakingZones(grid, state),
): CornerBraking[] {
  const n = grid.count;
  const inAnyCorner = new Uint8Array(n);
  for (const corner of corners) {
    for (let i = corner.start; ; i = (i + 1) % n) { inAnyCorner[i] = 1; if (i === corner.end) break; }
  }
  // Each braking zone belongs to one corner: the one that holds the zone end,
  // or else the nearest corner that starts within 60 m after it.
  const owner = new Map<number, StationRange>();
  for (const zone of zones) {
    let best = -1, bestDistance = Math.round(60 / grid.stepM) + 1;
    corners.forEach((corner, index) => {
      const inside = ahead(corner.start, zone.end, n) <= ahead(corner.start, corner.end, n);
      const distance = inside ? 0 : ahead(zone.end, corner.start, n);
      if (distance < bestDistance) { bestDistance = distance; best = index; }
    });
    if (best < 0) continue;
    const held = owner.get(best);
    if (!held || ahead(zone.start, zone.end, n) > ahead(held.start, held.end, n)) owner.set(best, zone);
  }
  const list = corners.map((corner, index) => {
    const zone = owner.get(index) ?? null;
    let minQ = Infinity;
    for (let i = corner.start; ; i = (i + 1) % n) { minQ = Math.min(minQ, state.q[i]!); if (i === corner.end) break; }
    const result: CornerBraking = {
      corner,
      zone,
      entrySpeedKmh: 3.6 * Math.sqrt(state.q[zone ? zone.start : corner.start]!),
      minSpeedKmh: 3.6 * Math.sqrt(minQ),
      brakingBeforeM: 0,
      brakingInsideM: 0,
      lateralUseAtOnset: 0,
      lateralUseMean: 0,
      followOn: false,
    };
    if (zone) {
      let sum = 0, count = 0;
      for (let i = zone.start; ; i = (i + 1) % n) {
        if (inAnyCorner[i]) result.brakingInsideM += grid.stepM; else result.brakingBeforeM += grid.stepM;
        sum += state.lateralUse[i]!; count++;
        if (i === zone.end) break;
      }
      result.lateralUseAtOnset = state.lateralUse[zone.start]!;
      result.lateralUseMean = sum / count;
    }
    return result;
  });
  list.forEach((braking, index) => {
    const previous = list[(index + list.length - 1) % list.length]!;
    if (braking.zone === null || previous.zone === null || previous === braking) return;
    const sinceExit = ahead(previous.corner.end, braking.zone.start, n);
    braking.followOn = sinceExit * grid.stepM <= 30 || sinceExit > n / 2;
  });
  return list;
}

export interface OvertakeSettings {
  /** Time gap of the attacker behind the leader at the start of the approach, s. */
  gapS: number;
  /** Attacker drag factor while it follows in the slipstream (1 = no tow). */
  towDragFactor: number;
  /** Clear lateral distance between the two cars when side by side, m. */
  sideGapM: number;
  /** Distance the attacker may trail at the squeeze point and still claim the corner, m. */
  claimLagM: number;
  /** Largest attacker performance advantage that is searched. */
  maxAdvantage: number;
  /**
   * Weight of the attacker's time after the squeeze point, relative to its time
   * up to it. Below 1 the attacker brakes later than its fastest line and gives
   * up time in the corner; near 0 it would stop in the corner.
   */
  exitWeight: number;
}

export const DEFAULT_OVERTAKE: OvertakeSettings = {
  gapS: 0.3,
  towDragFactor: 0.8,
  sideGapM: 0.3,
  claimLagM: 1.5,
  maxAdvantage: 0.12,
  exitWeight: 0.05,
};

export type Side = "inside" | "outside";

/** Free width a second car must have beside the primary line, beyond the side gap. */
const MIN_ROOM_M = 0.3;
/** Safety factor on the room that the second car needs to turn away from the track edge. */
const TURN_ROOM_FACTOR = 1;
/** Between the squeeze point and the apex the second car may cross the primary line by this much. */
const HOLD_TOLERANCE_M = 0.5;

export interface SideBySideZone {
  side: Side;
  /** Stations where the second car fits; null if there is no room at brake onset. */
  range: StationRange | null;
  /** Length of the part of the zone that lies after brake onset. */
  sharedBrakingM: number;
}

/**
 * Room for a second car beside the primary line before a corner. The scan
 * starts `leadM` before brake onset (or before the corner start for a flat
 * corner) and runs to the squeeze point or the apex.
 */
export function sideBySideZone(
  grid: TrackGrid,
  dyn: Dynamics,
  primary: LineState,
  braking: CornerBraking,
  side: Side,
  sideGapM: number,
  /** The zone does not start before this station (end of the previous corner). */
  earliest: number | null = null,
  leadM = 60,
): SideBySideZone {
  const n = grid.count;
  const lower = new Float64Array(n), upper = new Float64Array(n);
  offsetBounds(grid, dyn, primary.kappa, {}, lower, upper);
  const separation = 2 * dyn.halfWidth + sideGapM;
  const insideSign = braking.corner.direction === "L" ? 1 : -1;
  const sign = side === "inside" ? insideSign : -insideSign;
  const onset = braking.zone ? braking.zone.start : braking.corner.start;
  let lead = Math.round(leadM / grid.stepM);
  if (earliest !== null) lead = Math.min(lead, Math.max(0, ahead(earliest, onset, n) < n / 2 ? ahead(earliest, onset, n) : 0));
  const first = wrap(onset - lead, n);
  const free = (i: number): number => sign > 0 ?
    upper[i]! - (primary.offsets[i]! + separation) :
    (primary.offsets[i]! - separation) - lower[i]!;
  // A second car beside the primary line moves toward the track edge as fast as
  // that line does. It must still be able to turn parallel to the edge within
  // its lateral grip: at closing angle a and turn radius R that takes R (1 - cos a).
  const turnRoom = (i: number): number => {
    const closing = Math.max(0, free(i) - free(wrap(i + 1, n))) / grid.stepM;
    const radius = primary.q[i]! / (dyn.ay * (1 + dyn.downforce * primary.q[i]!));
    return TURN_ROOM_FACTOR * radius * (1 - 1 / Math.sqrt(1 + closing * closing));
  };
  const room = (i: number): number => free(i) - turnRoom(i);
  // The zone must already be open at brake onset; it ends at the first squeeze after it.
  // A second car needs MIN_ROOM_M of free width beyond the bare separation.
  if (room(onset) < MIN_ROOM_M) return { side, range: null, sharedBrakingM: 0 };
  let start = onset;
  while (start !== first && room(wrap(start - 1, n)) >= MIN_ROOM_M) start = wrap(start - 1, n);
  let end = onset;
  while (end !== braking.corner.apex && room(wrap(end + 1, n)) >= MIN_ROOM_M) end = wrap(end + 1, n);
  return { side, range: { start, end }, sharedBrakingM: ahead(onset, end, n) * grid.stepM };
}

function previousCornerEnd(brakings: CornerBraking[], braking: CornerBraking): number {
  const index = braking.corner.index;
  return brakings[(index + brakings.length - 1) % brakings.length]!.corner.end;
}

/**
 * Offset limits that keep a second car clear of the primary line inside a zone.
 * The demanded separation ramps in over 40 m before the zone and never exceeds
 * the free width. It ends at the squeeze point. From there to the apex the car
 * holds the inside: it may not move more than HOLD_TOLERANCE_M to the far side
 * of the primary line. After the apex only the track limits apply.
 */
function applyZone(
  grid: TrackGrid,
  dyn: Dynamics,
  primary: LineState,
  braking: CornerBraking,
  zone: SideBySideZone,
  sideGapM: number,
  offsetMin: Float64Array,
  offsetMax: Float64Array,
): void {
  if (zone.range === null) return;
  const n = grid.count;
  const lower = new Float64Array(n), upper = new Float64Array(n);
  offsetBounds(grid, dyn, primary.kappa, {}, lower, upper);
  const separation = 2 * dyn.halfWidth + sideGapM;
  const insideSign = braking.corner.direction === "L" ? 1 : -1;
  const sign = zone.side === "inside" ? insideSign : -insideSign;
  const rampIn = Math.round(40 / grid.stepM);
  const length = ahead(zone.range.start, zone.range.end, n);
  for (let k = -rampIn; k <= length; k++) {
    const i = wrap(zone.range.start + k, n);
    const share = k < 0 ? 1 + k / (rampIn + 1) : 1;
    const free = sign > 0 ? upper[i]! - primary.offsets[i]! : primary.offsets[i]! - lower[i]!;
    const demand = Math.min(share * separation, Math.max(0, free - 0.1));
    if (!(demand > 0)) continue;
    if (sign > 0) offsetMin[i] = Math.max(offsetMin[i]!, primary.offsets[i]! + demand);
    else offsetMax[i] = Math.min(offsetMax[i]!, primary.offsets[i]! - demand);
  }
  const apex = braking.corner.apex;
  if (ahead(zone.range.end, apex, n) > n / 2) return;
  for (let i = wrap(zone.range.end + 1, n); ; i = (i + 1) % n) {
    if (sign > 0) offsetMin[i] = Math.max(offsetMin[i]!, primary.offsets[i]! - HOLD_TOLERANCE_M);
    else offsetMax[i] = Math.min(offsetMax[i]!, primary.offsets[i]! + HOLD_TOLERANCE_M);
    if (i === apex) break;
  }
}

export interface SecondaryLine {
  trajectory: Trajectory;
  state: LineState;
  zones: SideBySideZone[];
  brakingZones: StationRange[];
}

/** Fastest lap that stays inside the primary line in every side-by-side zone. */
export function solveSecondaryLine(
  grid: TrackGrid,
  vehicle: VehicleSettings,
  primary: LineState,
  brakings: CornerBraking[],
  settings: OvertakeSettings = DEFAULT_OVERTAKE,
  marginLeft: ArrayLike<number> | null = null,
  marginRight: ArrayLike<number> | null = null,
): SecondaryLine {
  const dyn = dynamicsFromVehicle(vehicle);
  const n = grid.count;
  const offsetMin = new Float64Array(n).fill(-Infinity), offsetMax = new Float64Array(n).fill(Infinity);
  // A chicane exit is not a separate place to pass: it has no zone of its own.
  const zones = brakings.filter(braking => braking.zone !== null && !braking.followOn)
    .map((braking): SideBySideZone => {
      const zone = sideBySideZone(
        grid, dyn, primary, braking, "inside", settings.sideGapM, previousCornerEnd(brakings, braking),
      );
      // A zone is kept only if the lane it leaves is drivable: no turn below the turning radius.
      const trialMin = offsetMin.slice(), trialMax = offsetMax.slice();
      applyZone(grid, dyn, primary, braking, zone, settings.sideGapM, trialMin, trialMax);
      if (zone.range !== null && !hasDrivableStart(grid, dyn, {
        offsetMin: trialMin, offsetMax: trialMax, marginLeft, marginRight, initialOffsets: primary.offsets,
      })) return { side: zone.side, range: null, sharedBrakingM: 0 };
      offsetMin.set(trialMin); offsetMax.set(trialMax);
      return zone;
    });
  const trajectory = solveTrajectory(grid, vehicle, {
    offsetMin, offsetMax, marginLeft, marginRight, initialOffsets: primary.offsets,
  });
  const state = lineState(grid, dyn, trajectory.offsets);
  return { trajectory, state, zones, brakingZones: brakingZones(grid, state) };
}

/** Distances that the model car may leave the real line by, tried in this order, m. */
export const REAL_LINE_TOLERANCES_M = [0.5, 1];

/**
 * The real line as a line that the model car can drive: the fastest lap that
 * stays within a tolerance of the real line. The real line is known to about
 * 0.5 m, which is too rough to drive it point by point: the model lap is then
 * 60 to 110 % slower than the optimal lap. Where the real line is outside the track
 * limits, the limits hold. The solve starts from the optimal line. Null if no
 * tolerance gives a verified lap.
 */
export function solveRealLine(
  grid: TrackGrid,
  vehicle: VehicleSettings,
  real: ArrayLike<number>,
  optimal: ArrayLike<number>,
): { trajectory: Trajectory; toleranceM: number } | null {
  const n = grid.count;
  const low = new Float64Array(n), high = new Float64Array(n);
  offsetBounds(grid, dynamicsFromVehicle(vehicle), null, {}, low, high);
  const centre = Float64Array.from({ length: n }, (_, i) => Math.min(high[i]!, Math.max(low[i]!, real[i]!)));
  for (const toleranceM of REAL_LINE_TOLERANCES_M) {
    try {
      const trajectory = solveTrajectory(grid, vehicle, {
        offsetMin: centre.map(value => value - toleranceM), offsetMax: centre.map(value => value + toleranceM),
        initialOffsets: optimal,
      });
      if (trajectory.verified) return { trajectory, toleranceM };
    } catch { /* no drivable line this near to the real line */ }
  }
  return null;
}

/**
 * Expected on-track passes per race at a corner, calibrated on the 2026 season:
 * a Poisson regression of the real passes at 157 corners of 20 races on the
 * critical gap of the model, the speed at brake onset, and the speed drop
 * (tools/calibrate-overtakes.ts). On tracks left out of the fit the rank
 * correlation with the real counts is 0.68; the mean error is 3.0 passes. The
 * critical gap carries no signal: its coefficient is near zero.
 */
export const PASS_MODEL = { intercept: -5.92, criticalGap: 0.01, entrySpeed: 2.18, speedDrop: 0.64 };

export function expectedPasses(criticalGapS: number, entrySpeedKmh: number, minSpeedKmh: number): number {
  const gap = Number.isFinite(criticalGapS) ? Math.max(-0.5, criticalGapS) : -0.5;
  return Math.exp(PASS_MODEL.intercept + PASS_MODEL.criticalGap * gap + PASS_MODEL.entrySpeed * entrySpeedKmh / 100 +
    PASS_MODEL.speedDrop * (entrySpeedKmh - minSpeedKmh) / 100);
}

/** A pass belongs to the next corner apex ahead of it, up to 600 m ahead or at most 120 m behind. */
export function assignPasses(lapLengthM: number, apexM: number[], positionsM: ArrayLike<number>): { counts: number[]; unassigned: number } {
  const counts = apexM.map(() => 0);
  let unassigned = 0;
  for (let k = 0; k < positionsM.length; k++) {
    let best = -1, bestAhead = Infinity;
    apexM.forEach((apex, index) => {
      let ahead = apex - positionsM[k]!;
      if (ahead < -lapLengthM / 2) ahead += lapLengthM;
      if (ahead > lapLengthM / 2) ahead -= lapLengthM;
      if (ahead >= -120 && ahead <= 600 && ahead < bestAhead) { bestAhead = ahead; best = index; }
    });
    if (best >= 0) counts[best] = counts[best]! + 1; else unassigned++;
  }
  return { counts, unassigned };
}

export interface OvertakeAttempt {
  advantage: number;
  /** Positive: the attacker is alongside at the squeeze point with this much time in hand. */
  marginS: number;
  offsets: Float64Array;
  state: LineState;
  /** False if the solver stopped before it reached its final tolerance. */
  converged: boolean;
}

export interface OvertakeResult {
  corner: Corner;
  braking: CornerBraking;
  zone: SideBySideZone;
  /** Station where the approach starts and where the attacker rejoins the primary line. */
  windowStart: number;
  windowEnd: number;
  /** Attempt with equal cars, and the first attempt that succeeds (null if none). */
  equalCars: OvertakeAttempt | null;
  success: OvertakeAttempt | null;
  /** Largest starting gap from which an equal car still gets alongside, s (may be negative). */
  criticalGapS: number;
  /** Smallest searched performance advantage that succeeds; Infinity if none does. */
  requiredAdvantage: number;
  /** The same advantage expressed as lap time on the primary line, s per lap. */
  requiredLapGainS: number;
}

function scaledVehicle(vehicle: VehicleSettings, advantage: number): VehicleSettings {
  const factor = 1 + advantage;
  return {
    ...vehicle,
    axPlus0: vehicle.axPlus0 * factor,
    axMinus0: vehicle.axMinus0 * factor,
    ay0: vehicle.ay0 * factor,
    powerKw: vehicle.powerKw === null ? null : vehicle.powerKw * factor,
  };
}

/**
 * Overtake attempt at one corner. Both cars start the approach on the primary
 * line at the previous speed minimum, the attacker `gapS` behind and at the
 * leader's speed. The attacker's path is free inside the window except that
 * it must keep clear of the primary line in the side-by-side zone. Its time
 * to the squeeze point carries full weight; the rest of the window carries
 * little, so the solver finds the latest-braking line that still stays on
 * the track.
 */
export function analyzeOvertake(
  grid: TrackGrid,
  vehicle: VehicleSettings,
  primary: LineState,
  brakings: CornerBraking[],
  cornerIndex: number,
  settings: OvertakeSettings = DEFAULT_OVERTAKE,
  marginLeft: ArrayLike<number> | null = null,
  marginRight: ArrayLike<number> | null = null,
  onProgress?: (done: number, total: number) => void,
): OvertakeResult {
  const n = grid.count;
  const leaderDyn = dynamicsFromVehicle(vehicle);
  const braking = brakings[cornerIndex]!;
  const corner = braking.corner;
  const earliest = previousCornerEnd(brakings, braking);
  let zone = sideBySideZone(grid, leaderDyn, primary, braking, "inside", settings.sideGapM, earliest);
  if (zone.range === null) {
    const outside = sideBySideZone(grid, leaderDyn, primary, braking, "outside", settings.sideGapM, earliest);
    if (outside.range !== null) zone = outside;
  }
  const onset = braking.zone ? braking.zone.start : corner.start;
  // Approach start: the previous speed minimum, 150 m to 1200 m before brake onset.
  let windowStart = wrap(onset - Math.round(150 / grid.stepM), n);
  for (let back = Math.round(150 / grid.stepM); back <= Math.round(1200 / grid.stepM); back++) {
    const i = wrap(onset - back, n);
    if (primary.q[i]! < primary.q[windowStart]!) windowStart = i;
    if (primary.q[i]! > 1.3 * primary.q[windowStart]! && back * grid.stepM > 300) break;
  }
  const windowEnd = wrap(corner.end + Math.round(250 / grid.stepM), n);
  const base: OvertakeResult = {
    corner, braking, zone, windowStart, windowEnd,
    equalCars: null, success: null, criticalGapS: -Infinity, requiredAdvantage: Infinity, requiredLapGainS: Infinity,
  };
  if (zone.range === null) return base;
  const squeeze = zone.range.end;

  const frozen = new Uint8Array(n).fill(1);
  const weight = new Float64Array(n).fill(1);
  const dragScale = new Float64Array(n).fill(1);
  const speedLimit = new Float64Array(n).fill(Infinity);
  const offsetMin = new Float64Array(n).fill(-Infinity), offsetMax = new Float64Array(n).fill(Infinity);
  for (let i = wrap(windowStart + 1, n); i !== windowEnd; i = (i + 1) % n) frozen[i] = 0;
  for (let i = squeeze; i !== windowEnd; i = (i + 1) % n) weight[i] = settings.exitWeight;
  for (let i = windowStart; i !== zone.range.start; i = (i + 1) % n) dragScale[i] = settings.towDragFactor;
  speedLimit[windowStart] = primary.q[windowStart]!;
  applyZone(grid, leaderDyn, primary, braking, zone, settings.sideGapM, offsetMin, offsetMax);

  const leaderTime = (i: number): number => {
    const elapsed = primary.time[i]! - primary.time[windowStart]!;
    return elapsed < 0 ? elapsed + primary.lapTime : elapsed;
  };
  /** Null if the corridor holds no drivable line for this car. */
  const attempt = (advantage: number): OvertakeAttempt | null => {
    const dyn = dynamicsFromVehicle(scaledVehicle(vehicle, advantage));
    let solved: MinTimeResult;
    try {
      solved = solveMinTime(grid, dyn, {
        initialOffsets: primary.offsets, frozen, segmentWeight: weight, dragScale, speedLimit,
        offsetMin, offsetMax, marginLeft, marginRight,
      });
    } catch {
      return null;
    }
    // A solve that stopped early can hold a line that is not drivable.
    if (!solved.converged) return null;
    const state = lineState(grid, dyn, solved.offsets, { dragScale, speedLimit });
    let elapsed = state.time[squeeze]! - state.time[windowStart]!;
    if (elapsed < 0) elapsed += state.lapTime;
    const allowance = settings.claimLagM / Math.sqrt(primary.q[squeeze]!);
    return {
      advantage,
      marginS: leaderTime(squeeze) + allowance - (elapsed + settings.gapS),
      offsets: solved.offsets,
      state,
      converged: solved.converged,
    };
  };

  const steps = 6;
  let done = 0;
  const report = (): void => onProgress?.(++done, steps);
  const equal = attempt(0); report();
  if (equal === null) { onProgress?.(steps, steps); return base; }
  base.equalCars = equal;
  base.criticalGapS = settings.gapS + equal.marginS;
  let success: OvertakeAttempt | null = equal.marginS >= 0 ? equal : null;
  if (success === null) {
    const top = attempt(settings.maxAdvantage); report();
    if (top !== null && top.marginS >= 0) {
      // Bisection on the advantage between the failing and the passing attempt.
      let low = 0, high = settings.maxAdvantage;
      success = top;
      for (let k = 0; k < steps - 2; k++) {
        const middle = 0.5 * (low + high);
        const trial = attempt(middle); report();
        if (trial !== null && trial.marginS >= 0) { high = middle; success = trial; } else low = middle;
      }
    }
  }
  if (success !== null) {
    base.success = success;
    base.requiredAdvantage = success.advantage;
    base.requiredLapGainS = success.advantage === 0 ? 0 : primary.lapTime -
      lineState(grid, dynamicsFromVehicle(scaledVehicle(vehicle, success.advantage)), primary.offsets).lapTime;
  }
  onProgress?.(steps, steps);
  return base;
}
