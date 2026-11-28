# Optiline

<https://ahrvoje.github.io/optiline/>

<p align="center">
  <img src="./promo/optiline-promo.gif" alt="Optiline 12-second promo">
</p>

Optiline is a browser-based laboratory for minimum-lap-time racing lines. It finds the fastest closed trajectory inside a track, checks the result with an independent evaluator, and analyzes where a second car can overtake. The catalog holds six lab tracks with exact Pythagorean-hodograph (PH) boundaries and the 25 circuits of the 2026 Formula 1 calendar.

## Mathematical model

### Track representation

A lab track is a cyclic sequence of 64 centerline gates. The compiler interpolates them with a closed quintic PH B-spline. In complex form, a quadratic spline preimage $w(t)$ defines the centerline $\zeta(t)$ through

$$
w(t)=\sum_j c_jN_{j,2}(t),
\qquad
\zeta'(t)=w(t)^2.
$$

The lane boundaries are rational PH offsets at a constant distance on each side.

A circuit is a sampled centerline with a separate distance to the left and the right track edge at each point.

The solver sees both kinds as the same object: a periodic cubic spline through the centerline, sampled at stations of equal arc length (1 m on lab tracks, 2 m on circuits). Each station $i$ holds the position $\mathbf c_i$, the unit normal $\mathbf n_i$, the curvature, and the two edge distances.

### Vehicle and lap-time model

The quasi-steady model combines aerodynamic drag, downforce-scaled tire capacity, an engine power limit, and a longitudinal/lateral acceleration superellipse. With $q=v^2$,

$$
a_D=\frac{\rho C_DA}{2m}q,
\qquad
\chi=1+\frac{\rho C_LA}{2mg}q,
\qquad
a_y=q\kappa.
$$

The tire force per unit mass $t=a_x+a_D$ and the lateral acceleration must stay inside

$$
\left|\frac{t}{a_{x\pm 0}\,\chi}\right|^p+\left|\frac{q\kappa}{a_{y0}\,\chi}\right|^p\le 1,
\qquad
t\le\frac{P}{m\,v},
$$

with $a_{x+0}$ for traction and $a_{x-0}$ for braking. The power limit is optional.

The car also has a turning limit, $|\kappa|\le\kappa_{\max}$. Without a set value the turning radius is one car length. A point mass without this limit can slow to walking pace and pivot on the spot; the optimal line never comes near the limit, but a line that is forced into a corridor can.

## Optimizer

The unknowns are the lateral offset $n_i$ of the path and the squared speed $q_i$ at every station. The path points are $\mathbf r_i=\mathbf c_i+n_i\mathbf n_i$; segment lengths $l_i$ and node curvatures $\kappa_i$ follow from three neighboring points. The problem is

$$
\min_{n,q}\ \sum_i\frac{2\,l_i}{\sqrt{q_i}+\sqrt{q_{i+1}}}
+\frac{w}{h}\sum_i(\kappa_{i+1}-\kappa_i)^2
$$

subject to the friction superellipse at both ends of every segment, the power limit on every segment, the turning limit at every station, the speed ceiling, and the track limits on $n_i$ for the vehicle rectangle. The second term is a curvature-rate regularizer; it removes station-to-station chatter of the path.

The offset may change by at most 1.75 m per metre of station spacing (60° to the reference line). Beyond that, three neighboring points no longer describe the path between them: the curvature formula reads a sideways step as an almost straight line. A solve with corridor limits starts from the given line clamped into the corridor; that line is first relaxed toward least bending until it has no sideways step and no turn below the turning radius. A corridor limit never moves the car off the track: where the two conflict, the track limit holds.

All constraints are inequalities, so a primal-dual interior-point method that keeps every iterate strictly feasible needs only one symmetric positive definite band matrix per Newton step. One iteration costs $O(N)$; a lap converges in about 75 to 210 iterations (all 31 catalog tracks, repeat solves of the containment check included).

A solve result is not trusted directly:

1. The path is resampled as a smooth dense curve.
2. The lap time comes from the separate profile evaluator (implicit-midpoint forward and backward reach on conservative edge curvature).
3. The swept vehicle rectangle is tested against the track edges.
4. If the rectangle touches an edge, the solver margins grow at those stations and the solve repeats.

A line is marked as verified only if the solver converged, the rectangle stays on the track, and the lap time of step 2 agrees with the solver's own lap time within 0.5 %. The last test fails for a line that the dense curve cannot follow as the solver assumed.

### How close to the optimum

The result is a local optimum of the discretized problem. Measured on Azure Switchback (default: 1 m stations, smoothing weight 300, lap 34.618 s). The lap times in this section and in the next one are from the former lab car (900 kg, tire grip 0.61 g forward, 1.43 g braking, 1.53 g lateral, no power limit), the default car until 2026-11-27:

| Test | Result |
| --- | --- |
| Seven different starting lines, and the line of the earlier solver as the start | Same lap within 1 ms |
| Mesh of 2 m, 1 m, 0.5 m, 0.25 m | 34.618 s, 34.618 s, 34.659 s, 34.698 s: a finer mesh gives no faster lap |
| Smoothing weight 300, 100, 30, 3 | 34.618 s, 34.605 s, 34.598 s, 34.593 s: the smoothing costs about 0.07 % |
| 1,080 random smooth changes of the line (5 to 160 m wide, up to 0.5 m) | 14 are faster on the lap model, by 0.5 ms at most |
| Smooth waves added on the 280 m base straight | Every wave is slower: +0.004 s at 0.25 m amplitude, +0.14 s at 2 m |

More solver time therefore does not find a better line of this model. The fast solve comes from the formulation (exact derivatives, one banded Newton step per iteration), not from an early stop. Two limits remain: the method does not prove a global optimum, and the mesh finer than 0.5 m is slower to converge and less reliable.

### Comparison with the earlier population search

The earlier optimizer was a GPU population search (8 islands of 1,024 candidates) with a certified curvature finalizer. It ran for 30 minutes on each of two lab tracks (commit 737edfd, NVIDIA GPU, 2026-11-26). Both lines were then evaluated with the same profile evaluator and the same containment test.

| Track | Population search, 30 min | Interior point | Solve time |
| --- | ---: | ---: | ---: |
| Azure Switchback | 35.594 s (own certificate 35.545 s) | 34.618 s | 0.51 s |
| Silver Delta | 25.812 s (own certificate 25.793 s) | 24.843 s | 0.11 s |

The Azure Switchback line of the population search also left the track by 0.115 m in the containment test used here. The interior-point solver reaches the same lap within 1 ms from seven different starting lines on every lab track (`tests/unit/solver.test.ts` checks three). The population search and its certifier were removed after this comparison.

## Circuits

| Round | Circuit | Model lap | 2026 pole | Grip factor | On-track passes, 2026 race | Main overtaking places (passes); occasional places |
| ---: | --- | ---: | ---: | ---: | ---: | --- |
| 1 | Albert Park Circuit | 1:18.532 | 1:18.518 | 1.006 | 51 | T1 (14), T9 (11), T11 (10); 1 occasional |
| 2 | Shanghai International Circuit | 1:32.041 | 1:32.064 | 1.030 | 83 | T1-2 (23), T14 (35); 2 occasional |
| 3 | Suzuka Circuit | 1:28.775 | 1:28.778 | 1.000 | 52 | T2 (29), T16 (13); 1 occasional |
| 4 | Miami International Autodrome | 1:27.787 | 1:27.798 | 0.930 | 64 | T1 (15), T11 (19), T17 (23); 0 occasional |
| 5 | Circuit Gilles-Villeneuve | 1:12.591 | 1:12.578 | 1.017 | 40 | T10 (10), T13 (15); 3 occasional |
| 6 | Circuit de Monaco | 1:12.082 | 1:12.051 | 0.884 | 3 | none; 0 occasional |
| 7 | Circuit de Barcelona-Catalunya | 1:14.707 | 1:14.679 | 0.983 | 36 | T1 (19); 1 occasional |
| 8 | Red Bull Ring | 1:06.139 | 1:06.113 | 1.042 | 54 | T3 (17), T4-5 (12); 4 occasional |
| 9 | Silverstone Circuit | 1:28.083 | 1:28.111 | 0.943 | 52 | T6 (19), T15 (14); 0 occasional |
| 10 | Spa-Francorchamps | 1:44.364 | 1:44.361 | 0.982 | 53 | T5 (26), T18-19 (10); 1 occasional |
| 11 | Hungaroring | 1:17.221 | 1:17.207 | 1.029 | 50 | T1 (30); 2 occasional |
| 12 | Circuit Zandvoort | 1:11.167 | 1:11.163 | 1.078 | 30 | T1 (17); 1 occasional |
| 13 | Autodromo Nazionale Monza | 1:21.782 | 1:21.786 | 0.974 | 45 | T1 (19), T4 (12); 1 occasional |
| 14 | Madring (Madrid) | 1:31.817 | 1:31.824 | 0.889 | 19 | none; 2 occasional |
| 15 | Baku City Circuit | 1:42.502 | 1:42.526 | 0.853 | 43 | T1 (21), T3 (14); 1 occasional |
| 16 | Sepang International Circuit | 1:35.152 | 1:35.130 | 0.915 | 71 | T1 (28), T4 (19); 2 occasional |
| 17 | Marina Bay Street Circuit | 1:31.364 | 1:31.373 | 0.899 | 35 | T16 (12); 2 occasional |
| 18 | Circuit of the Americas | 1:34.009 | 1:34.035 | 0.987 | 51 | T4 (10), T12 (19); 2 occasional |
| 19 | Autódromo Hermanos Rodríguez | 1:16.501 | 1:16.514 | 0.932 | 24 | T1 (13); 0 occasional |
| 20 | Autódromo José Carlos Pace (Interlagos) | 1:10.150 | 1:27.470 (wet) | 0.982 (median) | 44 | T1 (17), T4 (13); 1 occasional |
| 21 | Las Vegas Strip Circuit | 1:33.873 | 1:33.893 | 0.857 | no data | no data |
| 22 | Lusail International Circuit | 1:25.400 | none | 0.982 (median) | no data | no data |
| 23 | Yas Marina Circuit | 1:25.040 | none | 0.982 (median) | no data | no data |
| cancelled | Jeddah Corniche Circuit | 1:31.449 | none | 0.982 (median) | no data | no data |
| cancelled | Bahrain International Circuit | 1:29.339 | none | 0.982 (median) | no data | no data |

- **Geometry:** the TUMFTM racetrack-database gives the centerline and measured edge distances for 13 circuits. The other 12 use OpenStreetMap centerlines with published or assumed widths. `tracks/source/README.md` lists the source, the licence, and the known weak sections of each circuit.
- **Car:** one point-mass car for all tracks, the default car of the app (`DEFAULT_VEHICLE` in `src/model/contracts.ts`): 770 kg, 553 kW, drag area 1.07 m², downforce area 2.18 m², tire grip 1.11 g forward, 1.68 g braking, 2.17 g lateral, top speed 351 km/h. `tools/calibrate-vehicle.ts` fits these values to the speed traces of eleven 2026 pole laps (`tools/fetch-pole-telemetry.mjs` downloads them from OpenF1). Against those laps the model speed differs by 9 to 20 km/h RMS per circuit, the corner minimum speeds by 7 to 23 km/h RMS, and the top speed by 0 to 14 km/h. A tire grip factor per circuit makes the model lap match the 2026 pole lap (`tools/calibrate-circuits.ts`). A circuit without a dry 2026 pole lap uses the median factor. The factor absorbs surface grip and everything that the flat point-mass model leaves out, so it is not a measured grip level.
- **Track edges from the real line:** `tools/fit-track-edges.ts` corrects the track edges with the real line and writes `tracks/source/edge-corrections-2026.json`. Before it, the centre of the real car was outside the mapped limit on up to 20 % of a lap (Spielberg 20 %, Mexico City 14 %, Silverstone and Singapore 9 %). The Madring keeps its source edges: there the correction made the model speeds worse against the measured pole-lap speeds (on the other 19 circuits it changed them by less than 0.6 km/h RMS). Step 1 moves the track sideways, width unchanged, until the band that the drivers use has the same room on both sides (0.2 to 1.1 m RMS over a lap, 3.4 m at most). Step 2 moves an edge out where the real car is still outside (2.7 m at most). The tool does not use the optimal line, it never makes the track narrower, and it keeps a step only if the solver verifies the corrected track (Melbourne and Singapore got a reduced correction for this reason, and the real line is still outside on 1 % and 3 % of their laps). The correction makes the track hold the real line; it does not bring the optimal line nearer to it. The real line is too rough (0.2 to 0.6 m) to give the shape of a corner: a first version that moved the track corner by corner onto the real line made the laps up to 9 s slower.
- **Real line:** the legend entry "Real line, 2026 qualifying" has a checkbox (off by default) that draws the driven line as red dots (each with a black and a white ring of 1 px, so they stay visible on every line and band), for the 20 circuits with a dry 2026 qualifying. The line is a smooth fit (local regression, outliers removed) through the fastest laps of up to 8 drivers (`tools/fetch-qualifying-lines.mjs`, OpenF1 position data). One lap has a sample only every 10 to 25 m; the merged laps have one about every 2 m. `tools/fit-real-lines.ts` places all laps on the centerline with one rigid transform (shift and rotation, known scale) and writes `tracks/source/real-lines-2026.json`. The drivers agree well: the median distance of a sample from the merged line is 0.2 to 0.6 m, and the merged line is within 0.1 to 0.4 m RMS of the pole lap alone. So the red dots are a good reference for the driven line, and most of the difference to the optimal line comes from the track geometry and the car model. The difference is 2.4 m RMS over the lap (Monza, Hungaroring) to 4.5 m (Shanghai); most of it is on the straights. In the corners of circuits such as the Hungaroring, Suzuka, Spielberg, Mexico City and Monza the two lines almost coincide. On Shanghai, Monaco and Baku the real line stays near the mapped centerline even in hairpins: there the mapped geometry or the position data is wrong, and the dots are not a reference. Three more reasons for a difference: on a straight the lateral position costs no lap time, so the two lines differ freely there; kerb use differs from corner to corner (the model uses its 0.5 m allowance at every apex); and many edge distances are assumed.
- **Kerbs:** on a circuit the car may leave each track edge by 0.5 m (the wheels of one side on the kerb); on the five circuits lined with walls (Monaco, Baku, Singapore, Jeddah, Las Vegas) by 0 m. The value is `KERB_M` in `tools/build-circuits.mjs`, or `kerbAllowanceM` in a circuit file. The solver limits and the containment test use the track edge plus this allowance, so the optimal line can pass the drawn edge by up to 0.5 m. Lab tracks and custom tracks have no allowance.
- **Build:** `node tools/build-circuits.mjs` writes `src/model/circuit-data.ts` from `tracks/source`.
- **Limits:** the track is flat (no elevation, no banking), the power is constant (no energy deployment, no overtake mode: the real 2026 car is faster out of a corner and loses 30 to 40 km/h to energy recovery at the end of a long straight), and many edge distances are assumed.

## Overtake analysis

The analysis uses the optimum as the primary line.

- **Corner:** a run of stations where the centerline turns one way with a radius below 400 m.
- **Braking zone:** a run where the tire force points backward by more than 2 m/s².
- **Side-by-side zone:** the stretch before a corner apex where a second car fits between the primary line and the track edge. It ends at the squeeze point: the last station where the second car still has room to turn away from that edge within its lateral grip. A zone whose lane is not drivable (a turn below the turning radius) is dropped; that corner then has no line for a second car.
- **Secondary line:** the fastest lap of a car that stays inside the primary line in every side-by-side zone and holds the inside from the squeeze point to the apex.
- **Overtake attempt:** both cars leave the previous corner on the primary line, the attacker a set time gap behind and in the slipstream. The attacker's path is then free, with the same two rules as the secondary line. The attempt succeeds if the attacker is alongside at the squeeze point.

The model gives each corner a critical gap: the largest starting gap from which an equal car gets alongside.

### Calibration on real races

The critical gap alone does not say how often cars pass. The analysis is therefore calibrated on the 2026 races:

1. `tools/fetch-race-data.mjs` downloads the position changes, laps, pit stops, and race-control messages of every race (OpenF1).
2. `tools/calibrate-overtakes.ts` keeps the on-track passes. It removes the first lap, pit-stop changes, safety-car and red-flag periods, cars far off their pace, and changes where the passing car was not within 3 s at the previous timing line. It places each pass on the lap and assigns it to the next corner ahead. The result is `tracks/source/overtakes-2026.json`.
3. A Poisson regression over 157 corners of 20 races gives the expected passes per race at a corner from the critical gap, the speed at brake onset, and the speed drop.

On tracks left out of the fit, the expected and the real counts have a rank correlation of 0.68 and a mean error of 3.0 passes per corner. The speed at brake onset carries most of the signal; the critical gap carries none (its coefficient is 0.01 per second). Track totals are predicted poorly (for example Madring 29 expected against 19 real, Monaco 18 against 3), so the model still misses what makes a whole track hard to pass on.

The app shows both numbers per corner: the expected passes (Exp.) and the real passes of the 2026 race (Real). A corner is a main overtaking place at 10 or more passes per race and an occasional place at 4 to 9. The real count decides where race data exists; the expectation decides elsewhere (lab tracks, Lusail, Yas Marina, Jeddah, Sakhir, Las Vegas).

The ZONES overlay draws corners in blue, primary-line braking in red, and secondary-line braking in orange, all translucent, so a braking zone that lies inside a corner is visible at once. Overtaking places are drawn in magenta over the full track width, stronger for a main place. The analysis runs by itself after every solve.

Limits of the real counts: the filter is my own and has no official reference (one press report counts four overtakes at the Madring, this filter counts 19); a pass is placed on the lap by lap-time share, good to about 100 to 200 m; Las Vegas is left out because its pit-stop records are incomplete.

### Legend, run line, and maneuver loop

- **Legend:** the top left of the track view names every line, band, and marker that is on the screen. The legend and the drawing read one style table (`LINE_STYLES` and `ZONE_COLORS` in `src/renderer/display-list.ts`), so they cannot disagree. A click on LEGEND folds it.
- **Run line:** the RUN LINE list selects the line that PLAY features: the optimal line, the inside (secondary) line, the real line, the attack line of the selected corner, or a saved profile. The selected car has the focus, and the chart shows its profile against the optimal line.
- **Real line as a run line:** the model car cannot drive the red dots point by point: they are known to about 0.5 m, and such a rough path makes the model lap 60 to 110 % slower than the optimal lap. The run therefore drives the fastest lap that stays within 0.5 m of the real line (`solveRealLine` in `src/solver/analysis.ts`; within 1 m on Melbourne, Singapore and the Madring, where 0.5 m holds no drivable line). The analysis summary shows its lap time. It is slower than the optimal lap by 1.1 s (Hungaroring), 1.2 s (Montreal), 1.5 s (Spielberg) up to 12 s (Baku, Madring). This number shows how well the mapped track agrees with the driven line: it is large where the mapped geometry is wrong.
- **Attack line as a run line:** the attack line has no lap of its own. Its profile is the fastest lap of the model car alone on that path, without the slipstream and without the leader.
- **Maneuver loop:** SHOW MANEUVER loops two equal cars through the selected corner. The leader drives the optimal line; the attacker drives the attack line of the analysis. Two examples are offered: a start just inside the critical gap (the pass) and a start 0.15 s outside it (the attempt that falls short). Where the critical gap is smaller than the nose-to-tail gap, only the failed attempt exists.

The solver does not model contact between cars. The loop adds two rules, for the animation only (`src/solver/overtake-demo.ts`): a car stays one car length behind where the two paths are less than a car width apart, and the car that does not own the corner at the squeeze point gives way and follows. The pass criterion is the same as in the analysis.

## Implementation

| Component | Implementation |
| --- | --- |
| Interface and visualization | Native HTML/CSS, TypeScript, Canvas 2D |
| Solver and analysis | TypeScript in a Web Worker (`src/solver`, `src/workers/solver-worker.ts`) |
| Persistence | IndexedDB profiles and custom tracks |
| Deployment | Static Vite build with relative URLs for GitHub Pages |

The application has no server-side component and no account system.

## Documents

| Document | Content |
| --- | --- |
| [LINE_OPTIMIZER.md](LINE_OPTIMIZER.md) | The full mathematical core: track and line representation, the optimisation problem, the interior-point method, the independent check, the derived lines, the calibration. Every formula and constant of the solver is in it |
| [PROJECT_SPECIFICATION.md](PROJECT_SPECIFICATION.md) | What the product must do, its data contracts, and its acceptance tests |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Modules, worker protocol, data pipeline, build and test |
| [tracks/source/README.md](tracks/source/README.md) | Source and licence of each circuit |

## References

1. R. T. Farouki, *Pythagorean-Hodograph Curves: Algebra and Geometry Inseparable*, Geometry and Computing, vol. 1, Springer, 2008. [doi:10.1007/978-3-540-73398-0](https://doi.org/10.1007/978-3-540-73398-0)
2. M. Massaro and D. J. N. Limebeer, “Minimum-Lap-Time Optimisation and Simulation,” *Vehicle System Dynamics*, vol. 59, no. 7, pp. 1069–1113, 2021. [doi:10.1080/00423114.2021.1910718](https://doi.org/10.1080/00423114.2021.1910718)
3. T. Lipp and S. Boyd, “Minimum-Time Speed Optimisation over a Fixed Path,” *International Journal of Control*, vol. 87, no. 6, pp. 1297–1311, 2014. [doi:10.1080/00207179.2013.875224](https://doi.org/10.1080/00207179.2013.875224)
4. A. Heilmeier et al., “Minimum Curvature Trajectory Planning and Control for an Autonomous Race Car,” *Vehicle System Dynamics*, vol. 58, no. 10, pp. 1497–1527, 2020. [doi:10.1080/00423114.2019.1631455](https://doi.org/10.1080/00423114.2019.1631455)
5. N. R. Kapania, J. K. Subosits, and J. C. Gerdes, “A Sequential Two-Step Algorithm for Fast Generation of Vehicle Racing Trajectories,” *Journal of Dynamic Systems, Measurement, and Control*, vol. 138, no. 9, article 091005, 2016. [doi:10.1115/1.4033311](https://doi.org/10.1115/1.4033311)
6. J. Nocedal and S. J. Wright, *Numerical Optimization*, 2nd ed., Springer, 2006. [doi:10.1007/978-0-387-40065-5](https://doi.org/10.1007/978-0-387-40065-5)
