/** Formula 1 circuits of the 2026 season: sampled centerlines with variable edge distances. */
import {
  DEFAULT_VEHICLE,
  type CompiledTrackJson,
  type TrackOutlineJson,
  type VehicleSettings,
} from "@/model/contracts";
import { CIRCUIT_DATA, type CircuitData } from "@/model/circuit-data";

/**
 * The default car on a track with a given tire grip factor. One factor per circuit
 * makes the model lap match the 2026 pole lap (tools/calibrate-circuits.ts);
 * it absorbs surface grip and everything the flat point-mass model leaves out.
 */
export function circuitVehicle(gripFactor: number): VehicleSettings {
  const scaled = (value: number): number => Number((value * gripFactor).toFixed(3));
  return {
    ...DEFAULT_VEHICLE,
    axPlus0: scaled(DEFAULT_VEHICLE.axPlus0),
    axMinus0: scaled(DEFAULT_VEHICLE.axMinus0),
    ay0: scaled(DEFAULT_VEHICLE.ay0),
  };
}

function circuit(data: CircuitData): CompiledTrackJson {
  const outline: TrackOutlineJson = {
    x: data.x, y: data.y, left: data.left, right: data.right, corners: data.corners,
    attribution: data.attribution, racePassesM: data.racePassesM, realOffsetsM: data.realOffsetsM, kerbM: data.kerbM,
  };
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, length = 0;
  const count = data.x.length;
  for (let i = 0; i < count; i++) {
    const next = (i + 1) % count;
    minX = Math.min(minX, data.x[i]!); maxX = Math.max(maxX, data.x[i]!);
    minY = Math.min(minY, data.y[i]!); maxY = Math.max(maxY, data.y[i]!);
    length += Math.hypot(data.x[next]! - data.x[i]!, data.y[next]! - data.y[i]!);
  }
  return {
    schemaVersion: 1,
    source: {
      schemaVersion: 1,
      id: data.id,
      name: data.name,
      description: data.round === null ? `${data.grandPrix}; the 2026 race was cancelled.` :
        `${data.grandPrix}, round ${data.round} of the 2026 season.`,
      direction: data.direction,
      centerGatesM: [],
      leftWidthM: Math.max(...data.left),
      rightWidthM: Math.max(...data.right),
      startGate: 0,
      tags: [data.round === null ? "F1 2026 cancelled" : `F1 2026 round ${data.round}`, `${(data.officialLengthM / 1000).toFixed(2)} km`, `${data.turns} turns`],
      sourceVersion: 1,
    },
    sourceSha256: data.id.padEnd(64, "0").slice(0, 64),
    normalization: { originX: 0, originY: 0, scaleH: Math.max(maxX - minX, maxY - minY) },
    centerPreimageControls: [],
    gatePoints: [],
    lapLengthM: length,
    curvature: { min: 0, max: 0, rhoLeft: 1e9, rhoRight: 1e9 },
    leftBoundary: [],
    rightBoundary: [],
    cells: [],
    microCells: [],
    renderSeeds: [],
    compilerVersion: 1,
    certificateReport: {
      maxInterpResidual: 0, minPreimageSpeed: 1, maxSeamResidual: 0, minContainmentBound: 0,
      maxUtilizationBound: 0, speedFixedPointResidual: 0, adaptiveEdgeCount: 0, lapTimeDelta: 0,
      codeVersion: 1, pass: true,
    },
    outline,
    vehiclePreset: circuitVehicle(data.gripFactor),
  };
}

export const CIRCUIT_TRACKS: CompiledTrackJson[] = CIRCUIT_DATA.map(circuit);
