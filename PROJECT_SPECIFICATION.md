# Optiline project specification

**Version:** 2.0. **Date:** 2026-11-28. **Status:** describes the product as it is built.

## 1. Documents

| Document | Content |
| --- | --- |
| `PROJECT_SPECIFICATION.md` (this file) | what Optiline is, what it must do, its data contracts, its acceptance tests |
| `LINE_OPTIMIZER.md` | the mathematical core: track and line representation, the optimisation problem, the solution method, the check, the derived lines, the calibration |
| `ARCHITECTURE.md` | modules, worker protocol, data pipeline, build and test |
| `README.md` | introduction for a visitor, circuit table, data sources |
| `tracks/source/README.md` | source and licence of each circuit |

Rules:

- A requirement uses the word **must**. A section reference such as "LO 7.5" means section 7.5 of `LINE_OPTIMIZER.md`.
- This file does not repeat formulas. Each requirement names the section of `LINE_OPTIMIZER.md` that defines it.
- Each document describes the present code. A change of the code and the change of its document belong to one commit.

## 2. Product goal

Optiline is a browser laboratory for minimum-lap-time racing lines. For a selected track and a simple car model it must:

1. find the fastest closed line and its speed profile (the **optimal line**);
2. check that result with an evaluator that is independent of the solver, and say plainly whether the check passed;
3. show where a second car can overtake, on a model that is calibrated against real races;
4. show the lines, the profile and the analysis in one view, and let the user play the lap back.

The catalog has six lab tracks and the 25 circuits of the 2026 Formula 1 calendar. The user can make and edit custom tracks.

### 2.1 Method in brief

This is a summary. `LINE_OPTIMIZER.md` is the definition.

| Step | What is done | LO |
| --- | --- | --- |
| Track | The centerline becomes a closed cubic spline, sampled at stations of equal arc length (1 m or 2 m). Each station has a position, a tangent, a curvature, and the distance to the left and right limit | 2 |
| Line | A line is one lateral offset per station. Segment lengths and curvatures come from three neighbouring points, with exact derivatives | 3 |
| Car | Point mass: drag, downforce-scaled friction superellipse, power limit, speed ceiling, turning limit; rectangle footprint for the track limits | 4 |
| Problem | Unknowns: the offset and the squared speed of every station. Objective: lap time plus a small curvature-rate term. Constraints: friction at both ends of every segment, power, turning limit, offset limits, speed limits. All are inequalities | 5 |
| Solver | Primal-dual interior-point method with strictly feasible iterates. One banded Cholesky factorisation per Newton step, so one iteration costs a time proportional to the number of stations | 6 |
| Check | The line is resampled as a smooth dense curve. A separate evaluator gives the lap time. The swept rectangle is tested against the limits; a miss tightens the solver limits and the solve repeats | 7 |
| Analysis | Corners, braking zones, side-by-side zones; inside line, attack line and real-line run are the same solver with corridor limits | 9 |
| Calibration | Car from pole-lap speed traces; one grip factor per circuit from the pole lap time; pass model from the on-track passes of the 2026 races | 10 |

## 3. Scope

**In scope**

- Flat two-dimensional tracks with a left and a right edge.
- One point-mass car with a rectangle footprint (LO 4).
- One optimal line per track and car; inside line; attack line per corner; real-line run on circuits with position data.
- Calibration of the car, the circuit grip and the pass model on public 2026 data, done offline by tools.
- A static web page. All computation runs in the browser.

**Out of scope**

- Elevation, banking, load transfer, yaw dynamics, tire wear and temperature, energy deployment.
- Contact between cars, defending lines, dirty air. (The maneuver loop is an animation with two stated rules, LO 9.10.)
- A proof of the global optimum (LO 13).
- A server, accounts, or any upload of user data.
- GPU computation. The page needs no WebGPU.

## 4. Terms

| Term | Meaning |
| --- | --- |
| Reference line | the centerline of the track as the solver sees it (LO 2) |
| Station | a point of the solver grid on the reference line, 1 m or 2 m apart (LO 2.4) |
| Line | one lateral offset per station (LO 3.1) |
| Dense curve | a line as 5 numbers per sample at equal arc length; the form for check, display and storage (LO 3.5) |
| Track edge | the drawn edge of the track |
| Limit | the track edge plus the kerb allowance; the car rectangle must stay inside it (LO 2.4) |
| Optimal line, primary line | the result of the minimum-lap-time solve (LO 5 to 7) |
| Verified | converged, contained, and lap times in agreement (LO 7.5) |
| Reported lap time | the lap time of the independent evaluator (LO 7.2) |
| Inside line, secondary line | fastest lap of a car that stays inside the primary line in every side-by-side zone (LO 9.6) |
| Attack line | line of the equal-car overtake attempt at one corner (LO 9.7) |
| Critical gap | largest start gap from which an equal car gets alongside (LO 9.7) |
| Real line | driven line of the 2026 qualifying, from position data (LO 10.4) |
| Real-line run | fastest lap of the model car within 0.5 m or 1 m of the real line (LO 9.8) |
| Run line | the line that PLAY features and whose profile the chart shows |

## 5. Units and frame

SI units in all computation and storage: m, s, kg, rad. The interface shows speed in km/h and the maximum speed setting in km/h. World frame: x right, y up, counterclockwise positive, left offset positive (LO 1).

## 6. Tracks

### 6.1 Track kinds

| Kind | Count | Geometry | Station spacing | Kerb allowance | Car |
| --- | ---: | --- | ---: | ---: | --- |
| Lab track | 6 | analytic PH centerline, constant width (LO Appendix A) | 1 m | 0 | default car |
| Circuit | 25 | sampled centerline, edge distance per point (LO 10.6) | 2 m | 0.5 m, or 0 m with walls | default car × grip factor |
| Custom track | any | PH centerline from a guide polygon that the user edits | 1 m or 2 m by length | 0 | default car |

Requirements:

- Every track must reach the solver as an outline (LO 2.1). The solver must treat all kinds the same way.
- A circuit must carry its source and licence note in the interface (`attribution`).
- The six lab tracks are `azure-switchback`, `silver-delta`, `emerald-crown`, `crimson-mesa`, `harbor-coil`, `sunset-ribbon` (`src/model/catalog.ts`).
- The circuits are generated data (`src/model/circuit-data.ts`). No one edits that file by hand.

### 6.2 Track record (`CompiledTrackJson`, `src/model/contracts.ts`)

The fields that the present code reads:

| Field | Use |
| --- | --- |
| `source.id`, `source.name`, `source.description`, `source.tags` | identity and catalog text |
| `source.centerGatesM` | guide polygon of a custom track (the editor moves these points) |
| `source.leftWidthM`, `source.rightWidthM` | constant edge distances of a lab or custom track |
| `centerPreimageControls` (128 complex), `gatePoints` (64) | PH centerline of a lab or custom track (LO A.1) |
| `leftBoundary`, `rightBoundary`, `cells` | drawing of a lab or custom track (LO A.2) |
| `lapLengthM` | chooses the station spacing (below 2500 m: 1 m) |
| `outline` | sampled geometry of a circuit; when present, the PH fields are empty |
| `vehiclePreset` | car of the track; absent: the default car |

`outline` (`TrackOutlineJson`): `x`, `y` (centerline points, m, driving order from the timing line), `left`, `right` (edge distance per point, m), `corners` (official turn number, name, distance from the timing line), `racePassesM` (distance of each on-track pass of the 2026 race, or null), `kerbM`, `realOffsetsM` (real line, one left-positive offset per point, or null), `attribution`.

The other fields of the record (`normalization`, `curvature`, `microCells`, `renderSeeds`, `certificateReport`, `sourceSha256`, `compilerVersion`) belong to the stored record format. The solver does not read them.

## 7. Car

The settings, their symbols, units and default values are in LO 4.1. Requirements:

- The default car (`DEFAULT_VEHICLE`) must be the result of the car calibration (LO 10.1). It is one car for all tracks.
- A circuit must use the default car with the three grip values multiplied by its grip factor (LO 10.2).
- The user can change every setting of LO 4.1 except the safety margin, inside the ranges of `VEHICLE_RANGES`. `kappaMax` and `powerKw` can be empty: no set turning limit (then one car length), no power limit.
- A change of a setting discards the optimal line and all analysis results. The page then shows the reference line with its checked profile. The settings are locked while a solve runs.
- RESET restores the car of the track.

## 8. Required results

### 8.1 Optimal line

- The solver must solve the problem of LO 5 with the method of LO 6, from the reference line as the start.
- The result must go through the check of LO 7. The lap time on the screen must be the reported lap time (LO 7.2), not the solver's own.
- The page must say whether the result is verified (LO 7.5). A result that is not verified must be marked as such ("Optimum failed the containment check"), and it cannot be saved.
- On every catalog track with its own car the result must be verified (section 12).
- STOP must end a running solve at once. The line that was on the screen before the run stays.
- While the solve runs, the page shows the iteration count, the solver's lap time, and the present line as a dashed "solver progress" line.

### 8.2 Analysis

After an optimal line exists, the page must compute by itself, without a user action:

1. the corners and the braking zones of the optimal line (LO 9.2, 9.3);
2. the inside line (LO 9.6);
3. the real-line run, on a circuit with a real line (LO 9.8);
4. the overtake attempt of every corner that has a braking zone and is not a follow-on corner (LO 9.7), one corner after the other.

Per corner the page must show: name, direction, speed at brake onset and lowest speed, braking distance before and inside the corner, lateral use at brake onset, critical gap, required advantage, expected passes (LO 9.9), and the real passes of the 2026 race where race data exists.

A corner is a **main overtaking place** at 10 or more passes per race and an **occasional place** at 4 to 9. The real count decides where it exists; the expected count decides elsewhere.

The user can change the start gap (0 to 3 s) and the slipstream drag reduction (0 to 60 %) and run the analysis again for one corner or for all.

### 8.3 Honest results

- A line that failed its check must not be drawn or offered as a run line (inside line, real-line run).
- A corner without a side-by-side zone must be shown as having no line for a second car.
- Numbers that come from a regression or from an assumption must be named as such in the interface or in the README (expected passes, grip factor, kerb allowance, assumed widths).

## 9. Interface

Single page, no navigation. Main parts: track list, track view (canvas), control panel with the tabs CONFIGURATION and ANALYSIS, profile chart.

| Function | Requirement |
| --- | --- |
| Track list | lab tracks, circuits, custom tracks. Selecting a track stops any solve, loads the car of the track, and shows the reference line with its checked profile |
| OPTIMIZE / STOP | starts the solve of section 8.1; while it runs the button is STOP |
| Settings | the car settings of LO 4.1, each with its unit, its limit equation and its constraint colour |
| Metrics | lap time, line length, iterations, smallest clearance to the limit, run time |
| Legend | names every line, band and marker that is on the screen. The legend and the drawing must read one style table, so they cannot disagree (`LINE_STYLES`, `ZONE_COLORS`). The real line has a checkbox in the legend, off by default |
| Lines | optimal line: solid orange, 5 px, drawn below the other lines so a line on top of it leaves an orange border. Inside line: dashed. Attack line of the selected corner: solid. Real line: red dots, each with a black and then a white ring of 1 px |
| ZONES overlay | corners, braking of the optimal line, braking of the inside line, and overtaking places as translucent bands over the track |
| Run line | list of: the optimal (or current) line, the inside line, the real-line run, the attack line of the selected corner, and each saved profile. The selected line has the focus of PLAY and of the chart. Choosing the real-line run switches the real-line dots on |
| PLAY | drives a car along each shown line by its own profile; speed factor selectable; ZOOM follows the focused car |
| Profile chart | speed, longitudinal and lateral acceleration, friction use (named "Stability"), curvature of the focused line, against time or track distance, with the optimal line as comparison. A ribbon shows which limit is active (speed, traction, braking, lateral, combined, drag) |
| SHOW MANEUVER | loops two cars through the selected corner by the rules of LO 9.10, with a pass example and a failed example |
| SAVE | stores the optimal line as a profile; only for a verified optimal line |
| Custom track | NEW creates an oval; the editor moves guide nodes; a lab track can be copied into a custom track; rename and delete. A circuit has no guide nodes and cannot be edited |

The page must work at a desktop width of 1080 px and above (`tests/e2e/responsive-layout.spec.ts`).

### 9.1 Small windows and touch

The design size of the page is 1024 x 700 px. In a smaller window (a phone, in either orientation) the whole page is scaled down until it fills the window; no part of the page is cut off.

The page has a wide layout and a narrow layout. The layout width decides (limit 1150 px), not the window width: a phone in landscape has the wide layout, a phone in portrait has the narrow layout.

No text and no control is cut off without a way to bring it into view (`tests/e2e/content-reach.spec.ts`, six window sizes from 390 x 844 to 1440 x 900):

- In the narrow layout the corner table of the overtake analysis is wider than its panel. The panel scrolls sideways, and the corner column stays in view beside the scrolled columns.
- The legend scrolls if the track view is too low for it.
- A long track title goes to more lines. The title, the legend, the RUN LINE list, the numbers of the track view and the bar of the track editor do not cover one another.
- Exception: the status line of the top bar ends with three dots if a long status does not fit.

Touch input (`tests/e2e/touch-gestures.spec.ts`):

| Gesture | Requirement |
| --- | --- |
| One-finger slide | on a list: scrolls the list (the panel of the overtake analysis also sideways). On the track view: moves the track camera, or a guide node of the track editor. On the profile chart: moves the profile cursor. It changes nothing else |
| Two-finger slide | moves the whole page, on any element (list, track view, chart, control). The list under the fingers does not scroll and the track camera does not move. The page edges stop at the window edges, so the fitted page does not move |
| One-finger double tap | zooms the whole page by a factor of 2 about the tap point; the next double tap goes back to the fitted page. It changes nothing else: no button, list of choices, track, legend entry, camera or cursor |
| Two-finger pinch | on the track view: zooms the track camera about the center of the fingers. On any other element: no effect (the page has only the two zoom steps of the double tap) |
| Single tap | operates the control under the finger. Because of the double tap, it does so 300 ms after the finger lifts |
| Text or number field | the browser handles a one-finger touch itself: focus, keyboard, text selection. A double tap on a field does not zoom the page |

The browser's own page zoom, page scroll and pull-to-refresh are off. Mouse input is not changed by the touch rules.

## 10. Storage and file formats

All user data stays in the browser (IndexedDB database `optiline`, version 1). Nothing is sent to a server.

| Store | Key | Content |
| --- | --- | --- |
| `tracks` | track fingerprint | custom tracks (`ImportedTrackRecord`: fingerprint, compiled track record, time stamp, number of saved profiles) |
| `profiles` | profile UUID | saved profiles (`SavedProfileJson`) |
| `runCheckpoints`, `preferences` | - | created with the database; the present page does not write them |

**Saved profile** (`SavedProfileJson`, `schemaVersion: 2`): id, name, time, track id and track fingerprint, the car settings of the run, line length, lap time, the profile nodes (LO 7.2), a certificate block, and `path`: the dense curve as `pathLengthM` and `samples` (5 numbers per sample: x, y, tangent x, tangent y, curvature).

- A profile of the present solver has `path`.
- A profile saved before 2026-11-26 has no `path` but `v2Representations` (a curvature series). The page must still open it (`src/optimizer/curvature-closure.ts` rebuilds its dense curve).
- Every profile that is read from the database is checked (`validateProfileShape`); a record that fails the check is ignored.
- The certificate block has fixed field names. The present page fills: `minContainmentBound` = smallest clearance, `maxUtilizationBound` = largest friction use, `adaptiveEdgeCount` = number of profile nodes, `lapTimeDelta` = difference between the reported and the solver's lap time, `codeVersion` = 3, `pass` = true.
- A saved profile belongs to one track fingerprint (SHA-256 of the canonical track source). Deleting a custom track deletes its profiles.

## 11. Data of the circuits

The circuit data is made offline (`ARCHITECTURE.md` section 6) and is part of the repository:

| File | Content | Made by |
| --- | --- | --- |
| `tracks/source/<id>.csv`, `<id>.json` | centerline, edge distances, facts, turn list | hand and scripts, see `tracks/source/README.md` |
| `tracks/source/calibration.json` | grip factor per circuit | `tools/calibrate-circuits.ts` |
| `tracks/source/overtakes-2026.json` | on-track passes of each 2026 race | `tools/calibrate-overtakes.ts` |
| `tracks/source/real-lines-2026.json` | real line per circuit | `tools/fit-real-lines.ts` |
| `tracks/source/edge-corrections-2026.json` | edge correction per circuit | `tools/fit-track-edges.ts` |
| `src/model/circuit-data.ts` | all of the above, as the page reads it | `tools/build-circuits.mjs` |

Requirements:

- Derived files must not silently disagree with the centerline they belong to. The real line and the edge correction carry the number of centerline points; the build leaves them out, with a warning, if the number differs. The edge correction also carries a key that the build copies into `circuit-data.ts`; the correction tool stops if the two keys differ.
- The licences of the sources must stay with the data (`tracks/source/README.md`).

## 12. Acceptance

The product is accepted when all of these pass.

| Check | Command | Expected |
| --- | --- | --- |
| Types | `npx tsc --noEmit` | no error |
| Unit tests | `npx vitest run` | 71 tests pass |
| Browser tests | `npx playwright test --project=desktop` | 11 tests pass |

What the unit tests prove (`tests/unit/solver.test.ts` and others):

| Property | Test |
| --- | --- |
| Spline and resampling are exact on a circle | "resamples a circle uniformly with exact length and curvature" |
| Lap model and independent evaluator agree on the centerline | "matches the display profile evaluator on the center line" |
| The solver converges on every lab track, improves on the centerline, and passes the independent check | "converges on every lab track …", "beats the former certified Silver Delta lap …" |
| The same optimum from different start lines | "reaches the same optimum from different starting lines" |
| The same lap on a coarser and a finer mesh | "finds the same lap on a coarser and on a finer mesh" |
| Frozen stations and corridors are honoured; the track limit wins over a corridor | "keeps frozen stations …", "lets the track limit win over a corridor limit …" |
| A line that leaves the track is reported | "reports a path that leaves the track" |
| Turning limit and slope limit hold | "keeps every path inside the turning limit of the car", "rejects a path with a sideways step" |
| Inside and attack lines are drivable on the lab tracks | "gives inside and attack lines on the lab tracks …" |
| Circuits have the right length and a usable turn list; the Madring lap matches its pole lap within 1 % | describe "circuits" |
| Real-line run is verified and inside its tolerance | describe "real line as a run line" |
| Pass expectation and pass assignment | describe "calibrated pass expectation" |
| Maneuver loop rules | `tests/unit/overtake-demo.test.ts` |
| Legend and drawing use the same strokes; real-line rings | `tests/unit/intermediate-rendering.test.ts` |
| A small window shows the whole page; only `ui-view.ts` reads a screen box; no style rule reads the window size | `tests/unit/ui-view.test.ts` |
| No content is cut off without a scroll, on a phone and on a desktop; one finger scrolls the corner table sideways | `tests/e2e/content-reach.spec.ts` |
| Lab tracks close exactly and have exact offset edges | `tests/unit/catalog.test.ts` |
| Old saved profiles still open | `tests/unit/v2-persistence.test.ts`, `tests/unit/v2-representations.test.ts` |

Reference results (2026-11-28): all 31 catalog tracks give a verified optimal line in 0.14 to 1.1 s; the lab-track values are in LO 12 and the circuit laps in `README.md`.

## 13. Known limits

The limits of the model and of the method are in LO 13. The limits of the circuit data are in `README.md` (section "Circuits") and `tracks/source/README.md`. Limits of the product:

- No import or export of files in the interface. (`src/persistence/import-export.ts` holds import and export functions that the page does not call. The page uses only its `validateProfileShape`, to check each profile that it reads from the database.)
- No undo in the track editor.
- A solve cannot be resumed; STOP discards it.
- One worker: the analysis of the corners runs one corner after the other.
