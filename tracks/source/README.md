# Circuit source data

`node tools/build-circuits.mjs` reads the files in this directory and writes `src/model/circuit-data.ts`.
`npx vite-node --config vitest.config.ts tools/calibrate-circuits.ts` writes `calibration.json` (tire grip factor per circuit); run the build again after it.

## Files

- `<id>.csv`: columns `x_m, y_m, w_tr_right_m, w_tr_left_m`. Centerline points in metres in driving order from the timing line, and the distance to the right and left track edge.
- `<id>.json`: lap length, turn list with distances from the timing line, 2026 pole lap, geometry source, width note, and the list of weak sections (`weakSections`).
- `overtakes-2026.json`: on-track passes of each 2026 race, as distances from the timing line, with the number of position changes that each filter step removed. Written by `tools/calibrate-overtakes.ts` from OpenF1 race data (unofficial timing data; check its terms before you publish more than these derived counts).
- `kerbAllowanceM` in a circuit file: usable kerb beyond each track edge in metres. Without it the build uses 0.5 m. It is 0 for Monaco, Baku, Singapore, Jeddah and Las Vegas (walls). The values are my estimate, not a measurement.
- `edge-corrections-2026.json`: change of the left and right edge distance at every centerline point, found from the real line by `tools/fit-track-edges.ts` (sideways shift with unchanged width, then more width where the real car is outside). `tools/build-circuits.mjs` adds it to the source edges. Its `key` is copied into `src/model/circuit-data.ts`, so the tool can tell that the two files agree. Delete the file and build again to get the source edges back. Order after a change: fit-track-edges, build-circuits, calibrate-circuits, build-circuits, calibrate-overtakes, build-circuits.
- `real-lines-2026.json`: driven line of the fastest laps of up to 8 drivers in each dry 2026 qualifying (smooth fit through their position samples) as the offset from the centerline (left positive, metres) at every centerline point of `src/model/circuit-data.ts`. Written by `tools/fit-real-lines.ts` from OpenF1 position data (`tools/fetch-qualifying-lines.mjs`) (same terms note as above). It belongs to one centerline: after a geometry change the build leaves it out until the fit runs again.
- `madring-centerline.csv`, `madring-corners.csv`: the Madring is prepared by the build script from these two files and a width table in the script.

## Licences

- **TUMFTM racetrack-database** (<https://github.com/TUMFTM/racetrack-database>): LGPL-3.0. Keep this notice with the data. The point order of some files was rotated so that the first point is at the timing line; the values are unchanged.
- **OpenStreetMap**: © OpenStreetMap contributors, Open Database License (ODbL) 1.0, <https://www.openstreetmap.org/copyright>. Attribution is required, and a database derived from these files stays under the ODbL.
- Public Formula 1 timing data was used only to choose the mapped ways, the driving direction, the timing-line position, the turn positions, and the pole lap times. Where a mapped line was moved toward it, the `<id>.json` file says so.

## Circuits

| id | Centerline | Licence | Track width | Weak sections |
| --- | --- | --- | --- | ---: |
| melbourne | OpenStreetMap relation 280443 | ODbL 1.0 | No sourced width figure found. Default 13 m used (6.5 m each side), constant. The 2021/22 works widened several corners (old numbering: T1 +2.5 m, T3  | 10 |
| shanghai | TUMFTM racetrack-database | LGPL-3.0 | Measured edge distances (TUMFTM) | 1 |
| suzuka | TUMFTM racetrack-database | LGPL-3.0 | Measured edge distances (TUMFTM) | 3 |
| miami | OpenStreetMap ways | ODbL 1.0 | No sourced width figure found. Default 13 m used (6.5 m each side), constant. Tilke only states that the track 'was widened by up to three meters' wit | 3 |
| montreal | TUMFTM racetrack-database | LGPL-3.0 | Measured edge distances (TUMFTM) | 2 |
| monaco | OpenStreetMap ways | ODbL 1.0 | No sourced general width figure found: default 11 m (5.5 m each side) is used, which is probably too wide for most of Monaco. Hairpin (turn 6): 7 m (3 | 6 |
| catalunya | OpenStreetMap relation 284540 | ODbL 1.0 | 12 m (6.0 m each side), constant: 'Width 12m / 39.37ft' on the motogp.com circuit specification page for Catalunya. No sourced local values. | 3 |
| spielberg | TUMFTM racetrack-database | LGPL-3.0 | Measured edge distances (TUMFTM) | 5 |
| silverstone | TUMFTM racetrack-database | LGPL-3.0 | Measured edge distances (TUMFTM) | 3 |
| spa-francorchamps | TUMFTM racetrack-database | LGPL-3.0 | Measured edge distances (TUMFTM) | 0 |
| hungaroring | TUMFTM racetrack-database | LGPL-3.0 | Measured edge distances (TUMFTM) | 2 |
| zandvoort | OpenStreetMap relation 13545573 | ODbL 1.0 | 10 m (5.0 m each side), constant: the only figure found is the tag width=10 on every OpenStreetMap way of the circuit (a mapper's estimate, not an off | 1 |
| monza | TUMFTM racetrack-database | LGPL-3.0 | Measured edge distances (TUMFTM) | 2 |
| madring | OpenStreetMap relation 18813472 | ODbL 1.0 | Per-turn widths from madring.com, 12 m elsewhere, 15 m assumed on the pit straight. | 5 |
| baku | OpenStreetMap ways | ODbL 1.0 | Sourced: maximum 13 m, minimum 7.6 m 'where it winds through the historic centre' (RaceFans track information; Wikipedia: 'narrow 7.6 m uphill section | 4 |
| sepang | TUMFTM racetrack-database | LGPL-3.0 | Measured edge distances (TUMFTM) | 2 |
| singapore | OpenStreetMap ways | ODbL 1.0 | No sourced width figure found. Default used: 11 m track, 5.5 m each side, constant. | 22 |
| austin | TUMFTM racetrack-database | LGPL-3.0 | Measured edge distances (TUMFTM) | 2 |
| mexico-city | TUMFTM racetrack-database | LGPL-3.0 | Measured edge distances (TUMFTM) | 2 |
| interlagos | TUMFTM racetrack-database | LGPL-3.0 | Measured edge distances (TUMFTM) | 2 |
| las-vegas | OpenStreetMap ways | ODbL 1.0 | No sourced width figure found. Default used: 11 m track, 5.5 m each side, constant. | 15 |
| lusail | OpenStreetMap relation 21297662 | ODbL 1.0 | 12 m (6.0 m each side), constant: 'Total Width 12m / 39.37ft' on the motogp.com circuit specification page for Lusail. That page still shows the 5.38  | 1 |
| yas-marina | OpenStreetMap relation 11378665 | ODbL 1.0 | No sourced general width found (a '12 m minimum' on the operator's track-hire pages could not be verified). | 14 |
| jeddah | OpenStreetMap ways | ODbL 1.0 | No sourced width figure found. Default used: 11 m track, 5.5 m each side, constant. | 9 |
| sakhir | TUMFTM racetrack-database | LGPL-3.0 | Measured edge distances (TUMFTM) | 2 |

## Limits that apply to every circuit

- The model is flat: no elevation and no banking.
- A width that is not measured (all OpenStreetMap circuits) is a published figure or a default, constant along the lap except where the `widthNote` says otherwise.
- The timing-line position is good to about 10 to 30 m.

## Madring

- Source: OpenStreetMap relation 18813472 "MadRing" (route=raceway). The 23 ways were chained into one ring, densified with a spline, and smoothed. Where the median racing line of five 2026 qualifying laps was more than 5 m from the mapped line, the line was moved sideways by the excess. This affects 939 m of the lap.
- The build script adds a blur of about 3.5 m and a minimum centerline radius of 9.5 m.
- Turn numbers were matched to the geometry by order, direction, and angle. Turns 5 and 6 are the least certain.
- Track width: per-turn values from the promoter's design table (<https://www.madring.com/en/circuit>), 12 m elsewhere. No figure is published for the pit straight; 15 m is assumed.
