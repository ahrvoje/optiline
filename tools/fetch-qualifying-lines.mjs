// Downloads the position trace of the fastest 2026 qualifying lap of each of the fastest drivers
// of each circuit from OpenF1 (https://openf1.org), at about 4 samples per second.
// Run: node tools/fetch-qualifying-lines.mjs <directory> [circuit id]
// The files are the input of tools/fit-real-lines.ts. They are not part of the repository.
// A circuit whose file is present is skipped, so a run that reached the time limit can be repeated.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const directory = process.argv[2];
const only = process.argv[3];
if (!directory) throw new Error("usage: node tools/fetch-qualifying-lines.mjs <directory> [circuit id]");
mkdirSync(directory, { recursive: true });
// The whole run has a hard limit; every request has its own timeout.
const watchdog = setTimeout(() => { console.error("time limit reached"); process.exit(2); }, 9 * 60 * 1000);

/** Number of drivers per circuit. */
const DRIVERS = 8;
/** A lap slower than the fastest lap by more than this share is not a fast lap. */
const MAX_SLOWER = 0.015;
/** OpenF1 circuit key -> circuit id in tracks/source. */
const CIRCUITS = {
  10: "melbourne", 49: "shanghai", 46: "suzuka", 63: "sakhir", 149: "jeddah", 151: "miami", 23: "montreal",
  22: "monaco", 15: "catalunya", 19: "spielberg", 2: "silverstone", 7: "spa-francorchamps", 4: "hungaroring",
  55: "zandvoort", 39: "monza", 153: "madring", 144: "baku", 12: "sepang", 61: "singapore", 9: "austin",
  65: "mexico-city", 14: "interlagos", 152: "las-vegas", 150: "lusail", 70: "yas-marina",
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function get(path) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    try {
      const response = await fetch(`https://api.openf1.org/v1/${path}`, { signal: controller.signal });
      clearTimeout(timer);
      if (response.status === 429) { await sleep(8000); continue; }
      if (!response.ok) return null;
      const body = await response.json();
      await sleep(1500);
      return Array.isArray(body) ? body : null;
    } catch {
      clearTimeout(timer);
      await sleep(3000);
    }
  }
  return null;
}

const sessions = await get("sessions?year=2026&session_name=Qualifying") ?? [];
for (const session of sessions) {
  const id = CIRCUITS[session.circuit_key];
  if (!id || session.is_cancelled === true || (only && id !== only)) continue;
  const file = join(directory, `${id}-laps.json`);
  if (existsSync(file)) { console.log(id, "already present"); continue; }
  const timed = (await get(`laps?session_key=${session.session_key}`) ?? [])
    .filter(lap => lap.lap_duration > 0 && lap.date_start && !lap.is_pit_out_lap);
  if (timed.length === 0) { console.log(id, "no laps"); continue; }
  // The fastest lap of each driver, fastest driver first.
  const byDriver = new Map();
  for (const lap of timed) {
    const best = byDriver.get(lap.driver_number);
    if (!best || lap.lap_duration < best.lap_duration) byDriver.set(lap.driver_number, lap);
  }
  const fastest = [...byDriver.values()].sort((a, b) => a.lap_duration - b.lap_duration);
  const chosen = fastest.filter(lap => lap.lap_duration <= fastest[0].lap_duration * (1 + MAX_SLOWER)).slice(0, DRIVERS);
  const laps = [];
  for (const lap of chosen) {
    const start = Date.parse(lap.date_start);
    const stamp = ms => new Date(ms).toISOString().replace("Z", "");
    const location = await get(`location?session_key=${session.session_key}&driver_number=${lap.driver_number}` +
      `&date>=${stamp(start - 3000)}&date<=${stamp(start + 1000 * lap.lap_duration + 3000)}`);
    if (!location || location.length < 100) continue;
    laps.push({
      driverNumber: lap.driver_number, lapNumber: lap.lap_number, lapDurationS: lap.lap_duration,
      // Time is in seconds from the lap start. OpenF1 position units are 0.1 m.
      location: location.map(row => [(Date.parse(row.date) - start) / 1000, row.x / 10, row.y / 10]),
    });
  }
  if (laps.length === 0) { console.log(id, "no position data"); continue; }
  writeFileSync(file, JSON.stringify({ id, sessionKey: session.session_key, laps }));
  console.log(id, "laps", laps.length, "from", laps[0].lapDurationS, "to", laps[laps.length - 1].lapDurationS, "s");
}
clearTimeout(watchdog);
