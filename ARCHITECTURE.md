# Optiline architecture

**Date:** 2026-11-28. **Status:** describes the code as it is.

This document says where each part of Optiline is, how the parts talk to each other, and how the data of the circuits is made. The mathematics is in `LINE_OPTIMIZER.md` ("LO" below). The requirements are in `PROJECT_SPECIFICATION.md`.

## 1. Overview

Optiline is a static web page. It has two threads and an offline data pipeline.

```text
                      browser
  ┌───────────────────────────────────────────────┐
  │  page thread (src/main.ts)                    │
  │    catalog, settings, canvas, chart, storage  │
  │                  │  commands   ▲  events      │
  │                  ▼             │              │
  │  solver worker (src/workers/solver-worker.ts) │
  │    grid → solve → check → analysis            │
  └───────────────────────────────────────────────┘

  offline (Node, tools/)                          repository
  OpenF1 data, maps ──► tools ──► tracks/source/*.json ──► src/model/circuit-data.ts
```

- All numerical work of a run is in the worker, so the page stays responsive and a solve can be stopped at once.
- The page never changes solver results. It draws them, plays them, and stores them.
- The offline tools use the same solver code as the page (`src/solver`), run under Node.

## 2. Repository layout

### 2.1 Parts that the page uses

| Path | Role |
| --- | --- |
| `src/index.html`, `src/*.css` | page markup and styles |
| `src/main.ts` | page logic: state, events, worker requests, playback, analysis tables |
| `src/ui-view.ts` | the one transform between layout pixels and screen pixels: fit of the page into a small window, UI zoom, UI slide |
| `src/touch-gestures.ts` | the one recognizer for touch input: tap, double tap, drag, scroll, slide, pinch |
| `src/workers/solver-worker.ts` | the only worker; runs every solve and analysis |
| `src/solver/periodic-spline.ts` | closed cubic spline, arc-length resampling (LO 2.2, 2.3) |
| `src/solver/track-grid.ts` | station grid from an outline (LO 2.4) |
| `src/solver/track-model.ts` | outline and grid of a catalog track, real-line offsets at the stations, track distance of a display line |
| `src/solver/lap-model.ts` | car constants, line geometry with derivatives, lap model on the stations (LO 3, 4, 8) |
| `src/solver/min-time.ts` | offset limits, start line, interior-point solver (LO 5, 6) |
| `src/solver/trajectory.ts` | dense curve, containment test, margin loop, `verified` (LO 7) |
| `src/solver/analysis.ts` | corners, braking zones, side-by-side zones, inside line, overtake attempt, real-line run, pass model (LO 9) |
| `src/solver/overtake-demo.ts` | data and rules of the maneuver loop (LO 9.10) |
| `src/solver/protocol.ts` | message types between the page and the worker |
| `src/optimizer/profile.ts` | independent speed profile and lap time (LO 7.2) |
| `src/optimizer/constraint-domain.ts` | which limit is active at a profile node (chart ribbon) |
| `src/optimizer/curvature-closure.ts`, `hybrid-basis.ts`, `fourier.ts`, `periodic-bspline.ts` | rebuild the dense curve of a saved profile that has no `path` (a profile saved before 2026-11-26); no other use |
| `src/model/contracts.ts` | shared types, `DEFAULT_VEHICLE`, colours, storage names |
| `src/model/catalog.ts` | the six lab tracks and the compiler of custom tracks (LO Appendix A) |
| `src/model/circuits.ts`, `circuit-data.ts` | the 25 circuits; `circuit-data.ts` is generated |
| `src/model/custom-track.ts`, `fingerprint.ts` | custom track sources; SHA-256 fingerprint of a track |
| `src/renderer/scene.ts`, `display-list.ts`, `canvas2d.ts` | scene → ordered primitives → Canvas 2D |
| `src/renderer/ph-tessellate.ts` | PH curve evaluation, exact offset edges, tessellation, dense-curve sampling |
| `src/renderer/camera.ts`, `vehicle-draw.ts`, `profile-chart.ts` | camera, car drawing, profile chart |
| `src/persistence/db.ts` | IndexedDB: custom tracks and saved profiles |
| `src/persistence/import-export.ts` | `validateProfileShape`: every profile read from the database is checked with it, and a record that fails is ignored. The file import and export functions of this module are not called by the page |

All of the kernel is TypeScript. There is no C, no WebAssembly and no GPU code. The optimizer is in `src/solver`; `src/optimizer` holds the independent evaluator, the limit classifier, and the reader of early saved profiles.

### 2.2 Tools and data

| Path | Role |
| --- | --- |
| `tools/build-circuits.mjs` | `tracks/source` → `src/model/circuit-data.ts` |
| `tools/calibrate-vehicle.ts` | fits the default car to pole-lap speed traces (LO 10.1) |
| `tools/calibrate-circuits.ts` | grip factor per circuit (LO 10.2) |
| `tools/calibrate-overtakes.ts` | real passes per race and the pass model (LO 10.3) |
| `tools/fit-real-lines.ts` | real line per circuit (LO 10.4) |
| `tools/fit-track-edges.ts` | edge correction per circuit (LO 10.5) |
| `tools/fetch-pole-telemetry.mjs`, `fetch-qualifying-lines.mjs`, `fetch-race-data.mjs` | download OpenF1 data into a directory outside the repository |
| `tools/stage-github-pages.mjs` | copies the build into the repository root for GitHub Pages |
| `tracks/source/` | circuit sources and derived data files; `README.md` there lists sources and licences |
| `tests/unit/`, `tests/e2e/` | Vitest and Playwright tests |

### 2.3 What is not in the repository

The raw OpenF1 downloads (section 6), the build output folder `dist/`, and `node_modules/`. The copy of the build in the repository root (`index.html`, `assets/`, `favicon.svg`) is in the repository, because GitHub Pages serves it.

## 3. Run-time structure

### 3.1 Page thread

`src/main.ts` holds the state of the page in module variables:

- the selected track, its fingerprint, the car settings;
- the current line (`currentLine`, a dense curve), its profile, and its check result;
- the analysis results: corners, primary and inside trajectory, real-line run, overtake results per corner;
- the playback and camera state, the saved profiles, the track editor state.

One `requestAnimationFrame` loop updates the playback or the maneuver loop, syncs the legend, and renders the scene.

#### 3.1.1 UI view

The page design needs 1024 x 700 layout pixels (`MIN_WIDTH`, `MIN_HEIGHT` in `src/ui-view.ts`). In a smaller window the layout keeps at least that size, with the aspect ratio of the window, and a CSS transform on `#app` scales the whole page down until it fills the window (`fitLayout`). In a window of the design size or larger there is no transform and the style sheet sizes the page.

The same transform holds the UI zoom (`toggleUiZoom`: factor `ZOOM_FACTOR` = 2 about a screen point, 160 ms) and the UI slide (`slideUi`; the page edges stop at the window edges). The layout does not change with zoom or slide, so the track camera, the chart and the controls keep their state.

- `layoutBox(element)` gives the screen position of an element and its size in layout pixels. All drawing sizes and all pointer positions go through it.
- `pixelRatio()` gives the device pixels per layout pixel for a canvas backing store. It includes the fit scale and the zoom, so a canvas has the resolution of its screen area.
- `window` resize calls `layoutUi` first, then the code that reads sizes.
- `html` has `touch-action: none` and `overscroll-behavior: none`; `body` has `overflow: clip`. The browser has no zoom, no page scroll and no scroll position of its own; it scrolls only the lists.
- The page has a wide and a narrow layout; the limit is a layout width of 1150 px. The style rules of the narrow layout are container queries on `#app` (`@container app`), so they read the layout width. A media query reads the window width, and in a small window that is not the layout width: a phone in landscape (844 x 390) has a layout of 1515 x 700 and gets the wide layout. No style sheet has a media query on the window size or a viewport unit; `tests/unit/ui-view.test.ts` scans for them.
- The texts and controls on the track view are the cells of one grid (`.viewer-overlays`): the title block (with the bar of the track editor as its last line) and the legend on the left, RUN LINE on the right, the numbers at the bottom. A long title goes to more lines and the legend moves down. The legend takes the pointer, so a drag or a wheel on it does not move the track view.
- A box whose content can be larger than the box scrolls; it does not hide the content. The legend scrolls if the track view is too low for it. The panel of the overtake analysis scrolls sideways in the narrow layout, where the corner table is wider than the panel; the corner column of the table stays in view. `tests/e2e/content-reach.spec.ts` measures all of this at six window sizes.

#### 3.1.2 Pointer input

Mouse and pen use pointer events on the two canvases (`bindCamera` and `bindUi` in `src/main.ts`): wheel zooms the track view, a drag moves it or a guide node, a double click fits the track, a drag on the chart moves the profile cursor.

Touch uses `src/touch-gestures.ts` only. One touch sequence (first finger down to last finger up) is exactly one of:

| Gesture | Condition | Effect |
| --- | --- | --- |
| tap | one finger, less than 10 px movement, at most 500 ms | after 300 ms without a second tap: the focus leaves the active field, then the control gets a click (a list of choices: `showPicker`; a surface: its `tap`) |
| double tap | second tap starts within 300 ms, within 40 px | `toggleUiZoom` at the tap point; no control gets a click |
| drag | one finger moves on a surface (track view, chart) | the surface gets begin, move, end: the same `viewDrag` object that the mouse uses, or the profile cursor |
| scroll | one finger moves on another element | the browser scrolls the list under the finger |
| slide | two fingers, center moves first | `slideUi`, on any element |
| pinch | two fingers on the track view, distance changes first | `zoomCameraAt` about the center of the fingers (the wheel uses the same function) |

A two-finger gesture locks to slide or to pinch when the center or the distance has changed by 10 px; the larger change decides. The pinch is possible only if both fingers started on the track view. A touch within 150 ms after a scroll movement stops the scroll and is not a tap. On a text or number field the browser handles a one-finger touch itself (focus, keyboard, text selection); the same holds for a list of choices if the browser has no `showPicker` or refuses it.

### 3.2 Worker and protocol

One worker serves one pair of track and car. The page creates it on the first request and sends `init` first. A change of the track or of the car, and STOP, **terminate** the worker; the next request makes a new one. There is no cancel message: a terminated worker cannot leave a half-finished result behind.

Commands (`SolverCommand`) and their events (`SolverEvent`), all in `src/solver/protocol.ts`:

| Command | Worker action | Events |
| --- | --- | --- |
| `init` (track, car) | builds the station grid; clears the primary line | none |
| `baseline` | evaluates the reference line with the independent evaluator and the containment test | `baseline` |
| `optimize` | `solveTrajectory`; then line state, corners, braking zones | `progress` (at most every 60 ms; with a path at most every 240 ms), then `optimized` with the trajectory, the corner list and the station spacing |
| `secondary` (settings) | `solveSecondaryLine` | `secondary` |
| `real` | `solveRealLine` from the primary line | `real` (run and tolerance, or null) |
| `overtake` (corner list, settings) | `analyzeOvertake` per corner; attack path; maneuver data | `overtakeProgress`, then one `overtake` per corner |
| any | a thrown error | `error` with the id of the command |

Rules of the protocol:

- **Request ids.** Every command except `init` carries an id from one counter of the page. The page keeps the latest id per kind (`baselineId`, `optimizeId`, `secondaryId`, `realId`, `overtakeId`) and ignores an event whose id is not the latest of its kind. A late answer can therefore never overwrite a newer one.
- **Order.** `secondary`, `real` and `overtake` need a primary line in the worker; without one the worker answers with an error.
- **Overtake queue.** The page sends one corner per `overtake` command and sends the next when the answer arrives. A new request replaces the waiting corners.
- **Transfer.** Large arrays are transferred, not copied.

`TrajectoryMessage` (one line, as the page gets it): reported lap time, line length, smallest clearance, `verified`, the solver's lap time, iterations, solve time, and four arrays: `pathSamples` (5 numbers per dense sample), `profileNodes` (7 numbers per node), `trackDistance` (track distance of each dense sample), `brakingRanges` (pairs of sample indices).

### 3.3 Sequence of a run

```text
select track ─► init ─► baseline ─────────────► "Verified center baseline"
OPTIMIZE ─────► optimize ─► progress … ───────► optimized (line, corners)
                                                  │
                    page then sends, by itself:   ├─► secondary ─► inside line
                                                  ├─► real ──────► real-line run (circuits with a real line)
                                                  └─► overtake (corner 1) ─► overtake (corner 2) ─► …
```

The attack line as a run line needs no worker call: the page evaluates the attack path with `evaluateProfile` on its own thread.

### 3.4 Call chain of one solve

```text
solveTrajectory (trajectory.ts)                      LO 7.4
  loop over margin rounds:
    solveMinTime (min-time.ts)                       LO 5, 6
      prepareStart → offsetBounds, relaxStartLine    LO 5.5, 6.1
      LapModel.setPath, solveSpeed (lap-model.ts)    LO 3, 8
      Newton iterations on a BandMatrix              LO 6.4 to 6.9
    sampleOffsetPath → fitClosedSpline, resampleByArcLength   LO 7.1
    checkContainment                                 LO 7.3
  evaluateProfile (optimizer/profile.ts)             LO 7.2
  → Trajectory { offsets, line, profile, minClearanceM, verified, margins }
```

The analysis functions call `solveTrajectory` (inside line, real-line run) or `solveMinTime` (overtake attempt) again with corridor limits, and `LapModel` for the speed state of a line.

## 4. Data forms

| Form | Where | Layout |
| --- | --- | --- |
| Outline | track record, tools | points with left and right edge distance, kerb allowance |
| Station grid (`TrackGrid`) | solver, analysis | arrays of length $N$: position, tangent, curvature, edges, limits |
| Offsets | solver, analysis | one number per station |
| Dense curve (`CurvatureLineSpec`) | check, display, playback, storage | 5 numbers per sample: x, y, tangent x, tangent y, curvature; equal arc length |
| Profile node (`ProfileNodeJson`) | chart, playback, storage | parameter (0 to 64 along the lap), distance, time, squared speed, acceleration, curvature, friction use |
| Line state (`LineState`) | analysis | per station: offset, squared speed, time, curvature, backward tire force, lateral share |
| PH line (`PhLineSpec`) | lab and custom tracks | 128 complex preimage controls, 64 gate points |

The lap parameter 0 to 64 of a profile node comes from the 64 gates of the lab tracks. For a dense curve it is only a scale: parameter 64 is one lap.

## 5. Rendering

- `src/renderer/scene.ts` describes what is on the screen: track, lines, zone bands, markers, cars, camera.
- `src/renderer/display-list.ts` turns a scene into an ordered list of primitives (fills, lines with width and dash, cars). The order is the draw order: lane, start stripe, track edges, analysis bands and markers, optimal line, solver progress, real line, inside line, attack line, saved lines, cars.
- `src/renderer/canvas2d.ts` draws the list on a Canvas 2D context. There is no GPU renderer.
- Lab-track edges are tessellated from their exact rational form until the chord error is below 0.35 CSS px. Circuit edges are polylines at 1 m stations.

## 6. Offline data pipeline

The raw downloads stay outside the repository. Every tool has a hard time limit and a timeout per request.

```text
fetch-pole-telemetry.mjs ──► calibrate-vehicle.ts ──► DEFAULT_VEHICLE (pasted into contracts.ts)
fetch-qualifying-lines.mjs ─► fit-real-lines.ts ────► tracks/source/real-lines-2026.json
                              fit-track-edges.ts ───► tracks/source/edge-corrections-2026.json
                              calibrate-circuits.ts ► tracks/source/calibration.json
fetch-race-data.mjs ────────► calibrate-overtakes.ts ► tracks/source/overtakes-2026.json, PASS_MODEL (pasted into analysis.ts)
tracks/source/* ────────────► build-circuits.mjs ───► src/model/circuit-data.ts
```

Commands (the TypeScript tools run with `npx vite-node --config vitest.config.ts <tool> [arguments]`; the `.mjs` tools with `node <tool> [arguments]`).

Order after a change of the geometry or of the real line:

1. `tools/fit-real-lines.ts <directory>` (if the centerline changed), then `tools/build-circuits.mjs`
2. `tools/fit-track-edges.ts`, then `tools/build-circuits.mjs`
3. `tools/calibrate-circuits.ts`, then `tools/build-circuits.mjs`
4. `tools/calibrate-overtakes.ts [directory]`; paste the printed `PASS_MODEL` into `src/solver/analysis.ts`; then `tools/build-circuits.mjs`
5. update the circuit table of `README.md`

Order after a change of the car or of the solver: steps 3 to 5. A new car comes from `tools/calibrate-vehicle.ts <directory> [rounds]`; its printed values are pasted into `DEFAULT_VEHICLE`.

## 7. Build, test, deploy

| Task | Command |
| --- | --- |
| Development server | `npm run dev` |
| Type check | `npx tsc --noEmit` (page, solver, unit tests) and `npx tsc -p tests/tsconfig.e2e.json` (browser tests, test configs) |
| Unit tests (Node, no DOM) | `npx vitest run` |
| Build | `npm run build` (Vite build into `dist/`, then `tools/stage-github-pages.mjs` copies `index.html`, `assets/` and `favicon.svg` into the repository root) |
| Browser tests | `npx playwright test --project=desktop` (builds and serves the preview on port 4173) |

- The build is static, with relative URLs. GitHub Pages serves the repository root, so the staged copy in the root is the deployed site. A change is live only after a commit and a push.
- The path alias `@` is `src/` (in `tsconfig.json`, `vite.config.ts`, `vitest.config.ts`).
- Toolchain versions are in `AGENTS.md`.

## 8. Structural guarantees

Each of these contracts is held by structure, not by care.

| Contract | How it is held |
| --- | --- |
| The lap time on the screen is the independent one | `Trajectory.profile` is made only by `evaluateProfile` inside `solveTrajectory`; the worker packs only that profile |
| "Verified" means all three tests | one expression in `solveTrajectory` sets `verified`; no other code sets it |
| A stale answer is never shown | request id per kind; an event with another id is dropped |
| STOP leaves no partial state | STOP terminates the worker; the page keeps its previous line |
| Legend and drawing agree | both read `LINE_STYLES`, `ZONE_COLORS`; `strokesOf` gives the stroke passes of a style to both |
| Layout pixels and screen pixels are not mixed | `layoutBox` and `pixelRatio` in `ui-view.ts` are the only readers of a screen box and of the device pixel ratio; `tests/unit/ui-view.test.ts` scans the source for any other reader |
| A layout rule reads the layout width, not the window width | the narrow layout is a container query on `#app`; `tests/unit/ui-view.test.ts` scans the style sheets for a media query on the window size and for viewport units |
| The overlays of the track view do not cover one another | they are the cells of one grid (`.viewer-overlays`); no position of one holds a size of another |
| A mouse handler never sees a touch | `touch-gestures.ts` stops the pointer events of a touch at the window (capture phase) |
| A double tap operates no control | the default of every touchend is cancelled, so the browser makes no click from a touch; the delayed tap of `touch-gestures.ts` is the only way from a touch to a control |
| A list does not scroll under two fingers | two-finger moves are cancelled; a scroll that started before the second finger landed is stopped in both directions (`lockScroll`) |
| A corridor cannot push the car off the track | `offsetBounds` applies the track limit after the corridor limit (LO 5.5) |
| The demonstration and the analysis agree on a pass | both use the claim allowance at the squeeze point (LO 9.7, 9.10) |
| Real line and edge correction belong to the present centerline | both files carry the point count; the build leaves them out if it differs |
| Edge correction and `circuit-data.ts` agree | the correction key is copied into `circuit-data.ts`; `fit-track-edges.ts` stops if the keys differ |
| A corrected track still has an optimal line | `fit-track-edges.ts` keeps a step only if `solveTrajectory` verifies the result |
| A saved profile belongs to its track | profiles are stored and read by the track fingerprint |
| Only checked lines are stored | SAVE needs an optimized and verified line |

## 9. Where to change what

| Change | Place | Then |
| --- | --- | --- |
| A solver constant | the file named in LO 11 | unit tests; calibration steps 3 to 5 of section 6 |
| The car model | `lap-model.ts` (stations), `min-time.ts` (constraints and derivatives), `optimizer/profile.ts` (independent evaluator), `constraint-domain.ts` (ribbon) | all four must hold the same force model; the test "matches the display profile evaluator on the center line" guards two of them |
| The default car | `DEFAULT_VEHICLE` | calibration steps 3 to 5 |
| A circuit | `tracks/source/<id>.csv`, `<id>.json` | the full order of section 6 |
| A line style | `LINE_STYLES` in `display-list.ts` | nothing else: the legend follows |
| A touch gesture or its limits | `touch-gestures.ts` (constants at the top) | `tests/e2e/touch-gestures.spec.ts`; the table of section 3.1.2 |
| A style rule for one of the two layouts | `@container app (max-width: 1150px)` in the style sheet; never `@media` with a width or a height | `tests/e2e/content-reach.spec.ts` |
| A new text or control on the track view | a cell of `.viewer-overlays`, or a part of an existing cell | `tests/e2e/content-reach.spec.ts` |
| A new element that takes a one-finger drag | add it to `surfaces` in `bindCamera` (`main.ts`); give it `touch-action: none` | a touch test for it |
| A worker message | `protocol.ts` | the compiler shows every place to update (`satisfies SolverCommand`, the event union) |

The car model is written out in three places (`lap-model.ts` with `min-time.ts`, and `optimizer/profile.ts`) on purpose: the independent evaluator must not share code with the solver, or it could not find an error in it.
