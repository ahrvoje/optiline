// Finds the tire grip factor of each circuit that makes the model lap match the 2026 pole lap.
// Run: npx vite-node --config vitest.config.ts tools/calibrate-circuits.ts
// Then run `node tools/build-circuits.mjs` again to store the factors in circuit-data.ts.
//
// A circuit without a dry 2026 pole lap gets the median factor of the others.
import { writeFileSync } from "node:fs";

import { CIRCUIT_DATA } from "@/model/circuit-data";
import { CIRCUIT_TRACKS, circuitVehicle } from "@/model/circuits";
import { solverGrid } from "@/solver/track-model";
import { solveTrajectory } from "@/solver/trajectory";

interface Entry { gripFactor: number; modelLapS: number; pole2026S: number | null; verified: boolean; calibrated: boolean; }

const MIN_FACTOR = 0.75, MAX_FACTOR = 1.1;
const result: Record<string, Entry> = {};
const lap = (index: number, factor: number) => solveTrajectory(solverGrid(CIRCUIT_TRACKS[index]!), circuitVehicle(factor));

CIRCUIT_DATA.forEach((data, index) => {
  if (data.pole2026S === null) return;
  // Lap time falls with grip roughly as factor^-0.45; iterate that model to a fixed point.
  let factor = 1, solved = lap(index, factor);
  for (let pass = 0; pass < 8 && Math.abs(solved.profile.lapTime - data.pole2026S) > 0.02; pass++) {
    const next = Math.min(MAX_FACTOR, Math.max(MIN_FACTOR, factor * (solved.profile.lapTime / data.pole2026S) ** (1 / 0.45)));
    if (next === factor) break;
    factor = next;
    solved = lap(index, factor);
  }
  factor = Number(factor.toFixed(3));
  solved = lap(index, factor);
  result[data.id] = {
    gripFactor: factor, modelLapS: Number(solved.profile.lapTime.toFixed(3)), pole2026S: data.pole2026S,
    verified: solved.verified, calibrated: true,
  };
  console.log(data.id.padEnd(18), "factor", factor.toFixed(3), "model", solved.profile.lapTime.toFixed(3),
    "pole", data.pole2026S.toFixed(3), "verified", solved.verified, "solve ms", solved.solveMs.toFixed(0));
});

const factors = Object.values(result).map(entry => entry.gripFactor).sort((a, b) => a - b);
const median = factors.length === 0 ? 1 : factors[Math.floor(factors.length / 2)]!;
CIRCUIT_DATA.forEach((data, index) => {
  if (result[data.id]) return;
  const solved = lap(index, median);
  result[data.id] = {
    gripFactor: median, modelLapS: Number(solved.profile.lapTime.toFixed(3)), pole2026S: null,
    verified: solved.verified, calibrated: false,
  };
  console.log(data.id.padEnd(18), "factor", median.toFixed(3), "(median)", "model", solved.profile.lapTime.toFixed(3),
    "verified", solved.verified);
});
writeFileSync(new URL("../tracks/source/calibration.json", import.meta.url), JSON.stringify(result, null, 2) + "\n");
