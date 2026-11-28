// Downloads the race data of one season from OpenF1 (https://openf1.org) into a local directory:
// position changes, laps, pit stops, and race-control messages of every Grand Prix.
// Run: node tools/fetch-race-data.mjs <directory> [year]
// The files are the input of tools/calibrate-overtakes.ts. They are not part of the repository.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const directory = process.argv[2];
const year = Number(process.argv[3] ?? 2026);
if (!directory) throw new Error("usage: node tools/fetch-race-data.mjs <directory> [year]");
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

const meetings = await get(`meetings?year=${year}`) ?? [];
for (const meeting of meetings) {
  const id = CIRCUITS[meeting.circuit_key];
  if (!id || meeting.is_cancelled === true || String(meeting.meeting_name).includes("Testing")) continue;
  const file = name => join(directory, `${id}-${name}.json`);
  if (["overtakes", "laps", "pit", "rc"].every(name => existsSync(file(name)))) { console.log(id, "already present"); continue; }
  const session = (await get(`sessions?meeting_key=${meeting.meeting_key}&session_name=Race`))?.[0]?.session_key;
  if (!session) { console.log(id, "no race session"); continue; }
  const parts = {
    overtakes: await get(`overtakes?session_key=${session}`),
    laps: await get(`laps?session_key=${session}`),
    pit: await get(`pit?session_key=${session}`),
    rc: await get(`race_control?session_key=${session}`),
  };
  if (!parts.overtakes || !parts.laps || parts.laps.length === 0) { console.log(id, "no race data"); continue; }
  for (const [name, value] of Object.entries(parts)) writeFileSync(file(name), JSON.stringify(value ?? []));
  console.log(id, "position changes", parts.overtakes.length, "laps", parts.laps.length);
}
clearTimeout(watchdog);
