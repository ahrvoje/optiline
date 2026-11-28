/**
 * Optiline shared data contracts (PROJECT_SPECIFICATION.md sections 6, 7 and 10).
 *
 * This module holds the types of the track record, the vehicle settings and
 * the persisted records, and the default car. The messages between the page
 * and the solver worker are in src/solver/protocol.ts. Some error codes,
 * counts and states in this file have no reader in the present page.
 */

/** Stable error codes (Appendix C). Errors are never identified by text. */
export type OpErrorCode =
  | "INVALID_INPUT"
  | "TRACK_CONSTRUCTION_FAILED"
  | "TRACK_OFFSET_CUSP"
  | "TRACK_BOUNDARY_INTERSECTION"
  | "CORRIDOR_CERTIFICATE_FAILED"
  | "PH_PROJECTION_FAILED"
  | "PH_RANK_DEFICIENT"
  | "PH_IRREGULAR"
  | "PH_INTERPOLATION_RESIDUAL"
  | "PH_SELF_INTERSECTION"
  | "PLAYBACK_ARC_LENGTH_INVERSION_FAILED"
  | "RECTANGLE_NOT_CONTAINED"
  | "DYNAMIC_PROFILE_FAILED"
  | "DYNAMIC_REFINEMENT_LIMIT"
  | "GPU_UNAVAILABLE"
  | "GPU_DEVICE_LOST"
  | "GPU_CERTIFICATION_MISMATCH"
  | "PROFILE_INCOMPATIBLE"
  | "PERSISTENCE_FAILED"
  | "STALE_MESSAGE";

/** Numeric values of the error codes. */
export const OP_ERROR_CODE_VALUES: Record<OpErrorCode, number> = {
  INVALID_INPUT: 1,
  TRACK_CONSTRUCTION_FAILED: 2,
  TRACK_OFFSET_CUSP: 3,
  TRACK_BOUNDARY_INTERSECTION: 4,
  CORRIDOR_CERTIFICATE_FAILED: 5,
  PH_PROJECTION_FAILED: 6,
  PH_RANK_DEFICIENT: 7,
  PH_IRREGULAR: 8,
  PH_INTERPOLATION_RESIDUAL: 9,
  PH_SELF_INTERSECTION: 10,
  PLAYBACK_ARC_LENGTH_INVERSION_FAILED: 11,
  RECTANGLE_NOT_CONTAINED: 12,
  DYNAMIC_PROFILE_FAILED: 13,
  DYNAMIC_REFINEMENT_LIMIT: 14,
  GPU_UNAVAILABLE: 15,
  GPU_DEVICE_LOST: 16,
  GPU_CERTIFICATION_MISMATCH: 17,
  PROFILE_INCOMPATIBLE: 18,
  PERSISTENCE_FAILED: 19,
  STALE_MESSAGE: 20,
};

export interface OpError {
  code: OpErrorCode;
  message: string;
  runVersion: number;
  /** Structured numeric detail fields; never parsed from message text. */
  detail: Record<string, number>;
}

/** First-failure rejection codes of a population search; no reader in the present page. */
export const REJECTION_LABELS = [
  "valid",
  "nonfinite_input",
  "projection_rank_failure",
  "projection_no_descent",
  "interpolation_residual",
  "irregular_preimage",
  "nonpositive_length",
  "racing_line_self_intersection",
  "rectangle_outside_corridor",
  "curvature_limit",
  "speed_envelope_no_convergence",
  "dynamic_infeasible",
  "nonfinite_lap_time",
] as const;
export type RejectionLabel = (typeof REJECTION_LABELS)[number];

/** Fixed topology of a PH line: 64 gates, 128 spans (LINE_OPTIMIZER.md, Appendix A). */
export const GATE_COUNT = 64;
export const SPAN_COUNT = 128;
export const MICRO_COUNT = 256;
export const INCUMBENT_EDGES = 1024;
export const MAX_PROFILE_EDGES = 8192;
export const CHAIN_COUNT = 1024;

/** Application states. */
export type AppState =
  | "loading"
  | "ready"
  | "optimizing"
  | "stopping"
  | "certifying"
  | "playing"
  | "paused"
  | "gpuLost"
  | "error";

/** Vehicle and dynamics settings (LINE_OPTIMIZER.md, section 4.1). Stored in SI units. */
export interface VehicleSettings {
  massKg: number;
  lengthM: number;
  widthM: number;
  safetyMarginM: number;
  vMaxMps: number;
  axPlus0: number;
  axMinus0: number;
  ay0: number;
  ellipseP: number;
  dragAreaM2: number;
  downforceAreaM2: number;
  airDensity: number;
  /** null = one car length (LINE_OPTIMIZER.md, section 4.2). */
  kappaMax: number | null;
  /** Engine power limit; null = traction-limited only. */
  powerKw: number | null;
}

export const GRAVITY = 9.80665;

/**
 * Point-mass stand-in for a 2026 Formula 1 car in qualifying trim.
 *
 * Fitted by tools/calibrate-vehicle.ts to the speed traces of eleven 2026 pole laps on circuits
 * with measured geometry (traction, braking, tire grip, drag, downforce, power). These values
 * are the result of that tool: the car with the least error on its own optimal lines. They give
 * 2.2 g of tire grip in a slow turn, 4.0 g in a turn at 250 km/h, and 4.7 g of braking at
 * 320 km/h. The traces do not separate tire grip from downforce well: values of ay0 from 21 to
 * 23.5 with downforce areas from 2.2 to 1.5 m^2 fit within 5 % of each other. The fit assumes
 * the kerb allowance of the circuits (0.5 m, see tools/build-circuits.mjs); without it the same
 * laps need more downforce.
 *
 * Fixed from the rules and the data, not fitted: mass (768 kg minimum plus fuel), width, and top
 * speed (highest pole-lap speed of 2026, 351 km/h). The turning limit stays at one car length
 * (5.4 m). The tightest driven radius of 2026 is about 7 m (Monaco hairpin), but with that limit
 * the solver finds no start line on some of the sampled circuits.
 *
 * The power is an average. The real car has more at low speed and loses 30 to 40 km/h to energy
 * recovery at the end of a long straight; one constant power cannot show both.
 */
export const DEFAULT_VEHICLE: VehicleSettings = {
  massKg: 770,
  lengthM: 5.4,
  widthM: 1.9,
  safetyMarginM: 0,
  vMaxMps: 97.5,
  axPlus0: 10.9,
  axMinus0: 16.45,
  ay0: 21.25,
  ellipseP: 2.0,
  dragAreaM2: 1.07,
  downforceAreaM2: 2.18,
  airDensity: 1.225,
  kappaMax: null,
  powerKw: 553,
};

export interface VehicleRange {
  min: number;
  max: number;
}
export const VEHICLE_RANGES: Record<Exclude<keyof VehicleSettings, "kappaMax" | "powerKw">, VehicleRange> & {
  kappaMax: VehicleRange;
  powerKw: VehicleRange;
} = {
  massKg: { min: 100, max: 5000 },
  lengthM: { min: 1, max: 30 },
  widthM: { min: 0.5, max: 12 },
  safetyMarginM: { min: 0, max: 2 },
  vMaxMps: { min: 1, max: 150 },
  axPlus0: { min: 0.1, max: 30 },
  axMinus0: { min: 0.1, max: 50 },
  ay0: { min: 0.1, max: 50 },
  ellipseP: { min: 1, max: 8 },
  dragAreaM2: { min: 0, max: 10 },
  downforceAreaM2: { min: 0, max: 20 },
  airDensity: { min: 0.5, max: 1.5 },
  kappaMax: { min: 0.001, max: 2 },
  powerKw: { min: 20, max: 2000 },
};

export interface OptimizerSettings {
  /** 64-bit seed as two u32 words. */
  seedLo: number;
  seedHi: number;
  deterministic: boolean;
  /** Translucent in-progress candidate lines shown, at most 64. */
  candidateVisibility: number;
}

/** Track source JSON, extension .optrack.json. */
export interface TrackSourceJson {
  schemaVersion: 1;
  id: string;
  name: string;
  description: string;
  direction: "counterclockwise" | "clockwise";
  centerGatesM: [number, number][];
  leftWidthM: number;
  rightWidthM: number;
  startGate: 0;
  tags: string[];
  sourceVersion: number;
}

/** Compiled track asset (PROJECT_SPECIFICATION.md, section 6.2). Numeric arrays have fixed lengths
 * recorded in schemas/compiled-track.schema.json. */
export interface CompiledTrackJson {
  schemaVersion: 1;
  source: TrackSourceJson;
  sourceSha256: string;
  normalization: { originX: number; originY: number; scaleH: number };
  centerPreimageControls: [number, number][]; // 128 complex pairs
  gatePoints: [number, number][]; // 64 physical gate points
  lapLengthM: number;
  curvature: { min: number; max: number; rhoLeft: number; rhoRight: number };
  leftBoundary: RationalOffsetSpanJson[];
  rightBoundary: RationalOffsetSpanJson[];
  cells: CorridorCellJson[];
  microCells: number[][]; // 256 lists, each up to 8 cell IDs
  renderSeeds: number[]; // tessellation seed parameters
  compilerVersion: number;
  certificateReport: CertificateReportJson;
  /** Sampled circuit geometry; when present the PH fields above are empty. */
  outline?: TrackOutlineJson;
  /** Vehicle settings that suit this track; the lab default applies if absent. */
  vehiclePreset?: VehicleSettings;
}

/** Closed centerline in driving order with per-point edge distances (m). */
export interface TrackOutlineJson {
  x: number[];
  y: number[];
  left: number[];
  right: number[];
  /** Official turn numbers with their distance from the start line. */
  corners: { number: number; name: string; distanceM: number }[];
  /** Distance from the timing line of every on-track pass of the 2026 race; null without race data. */
  racePassesM?: number[] | null;
  /** Width of usable kerb beyond each track edge, m (default 0): the car may leave the edge by this much. */
  kerbM?: number;
  /** Driven line of the fastest 2026 qualifying laps: offset from the centerline at each point, left positive, in metres. */
  realOffsetsM?: number[] | null;
  attribution: string;
}

export interface RationalOffsetSpanJson {
  srcSpan: number;
  u0: number;
  u1: number;
  /** Degree-9 homogeneous numerator controls [re, im] x 10. */
  h: [number, number][];
  /** Degree-9 weights, all > 0. */
  w: number[];
}

export interface CorridorCellJson {
  /** Normalized inequalities n.x <= b with |n| = 1; 3..8 rows. */
  halfSpaces: { nx: number; ny: number; b: number }[];
  gateLo: number;
  gateHi: number;
  neighbors: number[];
}

export interface CertificateReportJson {
  maxInterpResidual: number;
  minPreimageSpeed: number;
  maxSeamResidual: number;
  minContainmentBound: number;
  maxUtilizationBound: number;
  speedFixedPointResidual: number;
  adaptiveEdgeCount: number;
  lapTimeDelta: number;
  codeVersion: number;
  pass: boolean;
}

/** Saved profile (PROJECT_SPECIFICATION.md, section 10), extension .opprofile.json. */
export interface SavedProfileJson {
  schemaVersion: 2;
  profileId: string; // UUID v4
  name: string;
  createdAt: string; // ISO-8601 UTC
  trackId: string;
  trackFingerprint: string; // SHA-256
  vehicleSettings: VehicleSettings;
  dynamicSettings: OptimizerSettings;
  optimizerSeed: [number, number];
  lineLengthM: number;
  lapTimeS: number;
  profileNodes: ProfileNodeJson[];
  certificate: CertificateReportJson & { hash: string };
  /** Legacy profiles: discovery metadata, canonical curvature, optimality output. */
  v2Representations?: V2RepresentationsJson;
  /** Sampled path, 5 values per sample (x, y, tx, ty, kappa), uniform in arc length. */
  path?: { pathLengthM: number; samples: number[] };
}

export interface ProfileNodeJson {
  parameter: number;
  distance: number;
  time: number;
  q: number;
  acceleration: number;
  curvature: number;
  stability: number;
}

export interface DiscoveryRepresentationJson {
  schemaVersion: 2;
  kernelChartId: string;
  kernelModeCount: number;
  lateralFourierModes: number;
  lateralFourierCoefficients: number[];
  residualControlCount: number;
  residualCoefficients: number[];
  corridor: { lowerM: number; upperM: number; betaSafeRad: number };
}

export interface FinalCurvatureRepresentationJson {
  schemaVersion: 2;
  pathLengthM: number;
  winding: -1 | 1;
  fourierModes: number;
  fourierCoefficients: number[];
  residualControlCount: number;
  residualCoefficients: number[];
  closureModes: Array<
    | { kind: "constant" }
    | { kind: "cos" | "sin"; harmonic: number }
    | { kind: "bspline"; controlCount: number; index: number }
  >;
  closureCoefficients: number[];
  rigidTransform: { rotationRad: number; translationM: [number, number] };
  seamPhase: number;
  closureResiduals: { turn: number; x: number; y: number; maxAbs: number };
}

export interface OptimalityReportJson {
  closure: { turn: number; x: number; y: number; maxAbs: number };
  geometry: {
    lengthM: number;
    maxAbsCurvature: number;
    maxAbsCurvatureL: number;
    maxAbsCurvatureLL: number;
    minPathMetric: number;
    minProgress: number;
  };
  rectangle: { minimumClearanceM: number; continuouslyBounded: boolean };
  dynamics: {
    minimumSpeedMps: number;
    maximumSpeedMps: number;
    maximumAccelerationMps2: number;
    maximumBrakingMps2: number;
    maximumLateralAccelerationMps2: number;
    maximumSuperellipseUtilization: number;
    maximumDragAccelerationMps2: number;
    maximumDownforceMultiplier: number;
    speedOptimalityResidual: number;
    maxLateralJerk: number;
    rmsLateralJerk: number;
  };
  convergence: {
    meshLapTimesS: [number, number, number] | null;
    meshLapTimeDeltaS: number | null;
    bestTestedDescentS: number | null;
    fourierExtensionImprovementS: number | null;
    splineRefinementImprovementS: number | null;
    curvatureRefinementImprovementS: number | null;
  };
}

export interface V2RepresentationsJson {
  discovery: DiscoveryRepresentationJson;
  curvature: FinalCurvatureRepresentationJson;
  optimality: OptimalityReportJson;
}

/* ------------------------------------------------------------------ */
/* Rendering constants.                                                */
/* ------------------------------------------------------------------ */
export const LINE_COLORS = {
  certifiedBest: "#ff8a1f",
  provisionalBest: "#ffd19a",
  activeCandidates: "rgba(79,195,247,0.16)",
  leftBoundary: "#f1f3f5",
  rightBoundary: "#c8cdd2",
  centerlineIdle: "#58616b",
  invalidFlash: "#ef5350",
} as const;

export const CHART_COLORS = {
  speed: "#ff8a1f",
  longAccel: "#26c6da",
  latAccel: "#ec407a",
  utilization: "#66bb6a",
  utilizationOver: "#ef5350",
  curvature: "#ab8cff",
} as const;

/** Fixed color-blind-safe palette keyed by profile UUID. */
export const PROFILE_PALETTE = [
  "#4fc3f7",
  "#ffb74d",
  "#81c784",
  "#ba68c8",
  "#e57373",
  "#64b5f6",
  "#ffd54f",
  "#4db6ac",
  "#f06292",
  "#a1887f",
] as const;

export function profileColor(uuid: string): string {
  let h = 0;
  for (let i = 0; i < uuid.length; i++) h = (h * 31 + uuid.charCodeAt(i)) >>> 0;
  const color = PROFILE_PALETTE[h % PROFILE_PALETTE.length];
  return color ?? PROFILE_PALETTE[0];
}

/** IndexedDB layout (PROJECT_SPECIFICATION.md, section 10). */
export const DB_NAME = "optiline";
export const DB_VERSION = 1;
export const STORE_TRACKS = "tracks";
export const STORE_PROFILES = "profiles";
export const STORE_CHECKPOINTS = "runCheckpoints";
export const STORE_PREFERENCES = "preferences";

export const KMH_PER_MPS = 3.6;
