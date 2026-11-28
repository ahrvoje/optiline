// Downloads the car telemetry of the fastest 2026 qualifying lap of each circuit from OpenF1
// (https://openf1.org): speed, throttle, brake, and position at about 4 samples per second.
// Run: node tools/fetch-pole-telemetry.mjs <directory> [year]
// The files are the input of tools/calibrate-vehicle.ts. They are not part of the repository.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const directory = process.argv[2];
const year = Number(process.argv[3] ?? 2026);
if (!directory) throw new Error("usage: node tools/fetch-pole-telemetry.mjs <directory> [year]");
mkdirSync(directory, { recursive: true });
// The whole run has a hard limit; every request has its own timeout.
const watchdog = setTimeout(() => { console.error("time limit reached"); process.exit(2); }, 10 * 60 * 1000);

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

const sessions = await get(`sessions?year=${year}&session_name=Qualifying`) ?? [];
for (const session of sessions) {
  const id = CIRCUITS[session.circuit_key];
  if (!id || session.is_cancelled === true) continue;
  const file = join(directory, `${id}-pole.json`);
  if (existsSync(file)) { console.log(id, "already present"); continue; }
  const laps = (await get(`laps?session_key=${session.session_key}`) ?? [])
    .filter(lap => lap.lap_duration > 0 && lap.date_start && !lap.is_pit_out_lap);
  if (laps.length === 0) { console.log(id, "no laps"); continue; }
  const pole = laps.reduce((best, lap) => lap.lap_duration < best.lap_duration ? lap : best);
  const start = Date.parse(pole.date_start);
  const stamp = ms => new Date(ms).toISOString().replace("Z", "");
  const window = `session_key=${session.session_key}&driver_number=${pole.driver_number}` +
    `&date>=${stamp(start - 3000)}&date<=${stamp(start + 1000 * pole.lap_duration + 3000)}`;
  const car = await get(`car_data?${window}`), location = await get(`location?${window}`);
  if (!car || car.length < 100 || !location) { console.log(id, "no telemetry"); continue; }
  const seconds = row => (Date.parse(row.date) - start) / 1000;
  writeFileSync(file, JSON.stringify({
    id, sessionKey: session.session_key, driverNumber: pole.driver_number, lapNumber: pole.lap_number,
    lapDurationS: pole.lap_duration,
    // Time is in seconds from the lap start; speed in km/h; throttle and brake in percent.
    car: car.map(row => [seconds(row), row.speed, row.throttle, row.brake, row.n_gear]),
    // OpenF1 position units are 0.1 m.
    location: location.map(row => [seconds(row), row.x / 10, row.y / 10]),
  }));
  console.log(id, "driver", pole.driver_number, "lap", pole.lap_duration, "car samples", car.length, "position samples", location.length);
}
clearTimeout(watchdog);
