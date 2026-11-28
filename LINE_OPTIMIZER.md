# Optiline line optimizer: mathematical specification

**Status:** describes the code as it is. **Date:** 2026-11-28. **Code:** `src/solver/`, `src/optimizer/profile.ts`, `src/model/catalog.ts`, `tools/`.

This document gives the full mathematical core of Optiline: how a track and a line are represented, which optimisation problem is solved, how it is solved, how the result is checked, and how the other lines (inside line, attack line, real-line run) and the calibrated constants are made. A reader can build the same core from this document alone.

Related documents: `PROJECT_SPECIFICATION.md` (what the product must do) and `ARCHITECTURE.md` (modules, worker, data pipeline).

Rules of this document:

- Every constant has its code name and its file (section 11). If the document and the code disagree, one of them has a defect; the code value is the one that the tests and the calibration used.
- "Station" always means a point of the solver grid (section 2.4). "Sample" always means a point of a dense curve (section 7.1).
- All indices of stations and samples are cyclic: index $N$ is index $0$.
- Each symbol has one meaning in the whole document (section 1).

## Contents

1. Units, frame, symbols
2. Track reference line and station grid
3. Line representation
4. Vehicle model
5. Optimisation problem
6. Solution method (interior point)
7. Independent verification
8. Lap model on the stations
9. Derived lines and overtake analysis
10. Calibration of the constants
11. Table of constants
12. Measured behaviour
13. Known limits
- Appendix A. Lab tracks: Pythagorean-hodograph centerline

## 1. Units, frame, symbols

**Units.** SI everywhere in the solver: metre, second, kilogram, radian. Power is in kW in the settings and in W/kg inside the solver. Speeds are shown in km/h only in the interface.

**Frame.** World coordinates $(x, y)$ in metres, $x$ to the right (east), $y$ up (north). Angles and curvature are positive counterclockwise. A positive curvature is a left turn. A positive lateral offset is to the left of the driving direction.

**Symbols of the grid, the line and the car.**

| Symbol | Meaning | Code name |
| --- | --- | --- |
| $N$ | number of stations | `grid.count` |
| $h$ | station spacing along the reference line, m | `grid.stepM` |
| $L$ | length of the reference line, m | `grid.lengthM` |
| $\mathbf c_i$ | reference point of station $i$ | `grid.x`, `grid.y` |
| $\mathbf t_i$ | unit tangent of the reference line | `grid.tx`, `grid.ty` |
| $\boldsymbol\nu_i$ | left unit normal, $(-t_{y}, t_{x})$ | computed |
| $\kappa^c_i$ | curvature of the reference line, 1/m | `grid.kappa` |
| $e^L_i, e^R_i$ | distance to the left and right track edge, m | `grid.left`, `grid.right` |
| $E^L_i, E^R_i$ | distance to the left and right limit (edge plus kerb allowance), m | `grid.limitLeft`, `grid.limitRight` |
| $n_i$ | lateral offset of the line at station $i$, m | `offsets` |
| $q_i$ | squared speed at station $i$, m²/s²; $v_i = \sqrt{q_i}$ | `q` |
| $\mathbf r_i$ | point of the line at station $i$ | `model.px`, `model.py` |
| $l_i$ | length of segment $i$ (station $i$ to $i+1$), m | `model.length` |
| $\kappa_i$ | curvature of the line at station $i$, 1/m | `model.kappa` |
| $j$ | short for $i+1$ | `j`, `next` |
| $\ell$, $b_v$ | half length and half width of the vehicle rectangle, m | `dyn.halfLength`, `dyn.halfWidth` |
| $c_D$, $c_L$ | drag and downforce constants of section 4.2 | `dyn.drag`, `dyn.downforce` |
| $\Pi$ | engine power per unit mass, W/kg | `dyn.powerPerMass` |
| $\chi(q)$ | load factor $1 + c_L q$ | `load` |

The symbols of one method (the Newton step, the analysis, the lab tracks) are defined where they are used.

## 2. Track reference line and station grid

Files: `src/solver/periodic-spline.ts`, `src/solver/track-grid.ts`, `src/solver/track-model.ts`.

### 2.1 Outline: the input

Every track reaches the solver as an **outline**: a closed list of $M$ centerline points $\mathbf P_k$ in driving order, with the distance to the left edge and to the right edge at each point, and one kerb allowance for the whole track (`TrackOutline`: `x`, `y`, `left`, `right`, `kerbM`).

- **Circuit:** the outline is stored (`CompiledTrackJson.outline`). Its points are about 4 m apart (section 10.6). The kerb allowance is 0.5 m, or 0 m on five circuits with walls.
- **Lab track and custom track:** the outline is made from the analytic centerline (Appendix A): 4096 points at equal steps of the curve parameter, with the same constant edge distance at every point, and no kerb allowance (`outlineFromCompiledTrack`).

### 2.2 Closed cubic spline through the points

The reference line is the periodic $C^2$ cubic spline through the points $\mathbf P_k$, with the chord length as the parameter $u$ (`fitClosedSpline`).

Chord lengths and knots:

$$
\Delta u_k = \lVert \mathbf P_{k+1} - \mathbf P_k \rVert \gt 0, \qquad u_0 = 0, \qquad u_{k+1} = u_k + \Delta u_k .
$$

For each coordinate (written here for $y$; the same for $x$) the second derivatives $y''_k$ at the knots solve the cyclic tridiagonal system

$$
\Delta u_{k-1}\, y''_{k-1} + 2 (\Delta u_{k-1} + \Delta u_k)\, y''_k + \Delta u_k\, y''_{k+1}
= 6 \left( \frac{y_{k+1} - y_k}{\Delta u_k} - \frac{y_k - y_{k-1}}{\Delta u_{k-1}} \right), \qquad k = 0 \dots M-1 .
$$

The code solves it with the Thomas algorithm and the Sherman-Morrison formula for the two corner entries. Any exact solver gives the same result.

On segment $k$ with the local parameter $\theta \in [0, 1]$ and $\bar\theta = 1 - \theta$:

$$
y(\theta) = \bar\theta\, y_k + \theta\, y_{k+1} + \frac{\Delta u_k^2}{6} \left( (\bar\theta^3 - \bar\theta)\, y''_k + (\theta^3 - \theta)\, y''_{k+1} \right)
$$

$$
\frac{dy}{du} = \frac{y_{k+1} - y_k}{\Delta u_k} + \frac{\Delta u_k}{6} \left( (1 - 3\bar\theta^2)\, y''_k + (3\theta^2 - 1)\, y''_{k+1} \right), \qquad
\frac{d^2y}{du^2} = \bar\theta\, y''_k + \theta\, y''_{k+1} .
$$

Below, $\mathbf S(\theta)$ is the spline point and $\mathbf S'$, $\mathbf S''$ are its derivatives with respect to $u$.

### 2.3 Resampling at equal arc length

`resampleByArcLength(spline, count)` returns `count` points at equal steps of arc length.

- **Arc length of a part of a segment.** The length from $0$ to $\theta$ on segment $k$ is the 3-point Gauss-Legendre value
  $\text{len}_k(\theta) = \theta\, \Delta u_k \sum_{g=1}^{3} \omega^G_g\, \lVert \mathbf S'(\theta\, \xi_g) \rVert$, with the nodes $\xi = (0.1127016653792583,\ 0.5,\ 0.8872983346207417)$ and the weights $\omega^G = (5/18,\ 8/18,\ 5/18)$.
- **Total length.** $L = \sum_k \text{len}_k(1)$.
- **Sample $i$** lies at the arc length $L\,i/\text{count}$. Its segment comes from the running sum of the $\text{len}_k(1)$. With "need" = the arc length that is left inside the segment, the local parameter starts at $\text{need} / \text{len}_k(1)$ and is improved by at most 6 Newton steps $\theta \leftarrow \text{clamp}\big(\theta - (\text{len}_k(\theta) - \text{need}) / (\Delta u_k\, \lVert \mathbf S'(\theta) \rVert),\ 0,\ 1\big)$, until the error is below $10^{-12}(1 + L)$.
- **Output per sample:** position, unit tangent $\mathbf S' / \lVert \mathbf S' \rVert$, curvature $(x' y'' - y' x'') / \lVert \mathbf S' \rVert^3$, and the fractional source index $k + \theta$.

### 2.4 Station grid

`gridFromOutline(outline, targetStepM)`:

$$
N = \max\big(64,\ \text{round}(L / h_{\text{target}})\big), \qquad h = L / N .
$$

- $h_{\text{target}}$ is 1 m if the stored lap length of the track is below 2500 m, else 2 m (`solverStepM`). So lab tracks have 1 m stations and circuits have 2 m stations.
- The stations are the $N$ equal-arc-length samples of section 2.3: $\mathbf c_i$, $\mathbf t_i$, $\kappa^c_i$.
- The edge distances $e^L_i, e^R_i$ are the linear interpolation of the outline values at the fractional source index of the station.
- The limits are $E^L_i = e^L_i + \text{kerb}$ and $E^R_i = e^R_i + \text{kerb}$. The solver and the containment test use the limits. The drawing uses the edges.

The grid of a track is made once and kept (`solverGrid`).

## 3. Line representation

File: `src/solver/lap-model.ts` (`LapModel.setPath`).

### 3.1 The line is one offset per station

A line is the vector $n = (n_0 \dots n_{N-1})$ of lateral offsets from the reference line:

$$
\mathbf r_i = \mathbf c_i + n_i\, \boldsymbol\nu_i , \qquad \boldsymbol\nu_i = (-t_{y,i},\ t_{x,i}) .
$$

This is the only parameterisation of a line inside the solver. It has $N$ free values. Closure is structural: the stations are cyclic, so every offset vector is a closed line. The reference line is $n = 0$.

### 3.2 Segment length and node curvature

With $\mathbf a_i = \mathbf r_i - \mathbf r_{i-1}$ and $\mathbf b_i = \mathbf r_{i+1} - \mathbf r_i$:

$$
l_i = \lVert \mathbf b_i \rVert, \qquad
\kappa_i = \frac{2\, (\mathbf a_i \times \mathbf b_i)}{\lVert \mathbf a_i \rVert\, \lVert \mathbf b_i \rVert\, \lVert \mathbf a_i + \mathbf b_i \rVert}, \qquad
\mathbf a \times \mathbf b = a_x b_y - a_y b_x .
$$

$\kappa_i$ is the signed inverse radius of the circle through the three points $\mathbf r_{i-1}, \mathbf r_i, \mathbf r_{i+1}$.

### 3.3 Exact first derivatives

The solver needs the first derivatives of $l_i$ and $\kappa_i$ with respect to the offsets.

Length:

$$
\frac{\partial l_i}{\partial n_i} = -\frac{\mathbf b_i \cdot \boldsymbol\nu_i}{l_i}, \qquad
\frac{\partial l_i}{\partial n_{i+1}} = \frac{\mathbf b_i \cdot \boldsymbol\nu_{i+1}}{l_i} .
$$

Curvature. Write $\mathbf a, \mathbf b$ for $\mathbf a_i, \mathbf b_i$, $\mathbf d = \mathbf a + \mathbf b$, $\gamma = 2 / (\lVert\mathbf a\rVert\, \lVert\mathbf b\rVert\, \lVert\mathbf d\rVert)$, and $\mathbf v^{\perp} = (-v_y, v_x)$ for any vector $\mathbf v$. The gradients of $\kappa_i$ with respect to the points $\mathbf r_{i-1}$, $\mathbf r_i$, $\mathbf r_{i+1}$ are

$$
\mathbf g_{-} = \gamma\, \mathbf b^{\perp} + \kappa_i \left( \frac{\mathbf a}{\lVert\mathbf a\rVert^2} + \frac{\mathbf d}{\lVert\mathbf d\rVert^2} \right)
$$

$$
\mathbf g_{0} = -\gamma\, \mathbf d^{\perp} - \kappa_i \left( \frac{\mathbf a}{\lVert\mathbf a\rVert^2} - \frac{\mathbf b}{\lVert\mathbf b\rVert^2} \right)
$$

$$
\mathbf g_{+} = \gamma\, \mathbf a^{\perp} - \kappa_i \left( \frac{\mathbf b}{\lVert\mathbf b\rVert^2} + \frac{\mathbf d}{\lVert\mathbf d\rVert^2} \right)
$$

and the derivatives with respect to the offsets are the projections on the normals:

$$
\frac{\partial \kappa_i}{\partial n_{i-1}} = \mathbf g_{-} \cdot \boldsymbol\nu_{i-1}, \qquad
\frac{\partial \kappa_i}{\partial n_{i}} = \mathbf g_{0} \cdot \boldsymbol\nu_{i}, \qquad
\frac{\partial \kappa_i}{\partial n_{i+1}} = \mathbf g_{+} \cdot \boldsymbol\nu_{i+1} .
$$

Code names: `lengthSelf`, `lengthNext`, `kappaPrev`, `kappaSelf`, `kappaNext`.

### 3.4 Regular line

`setPath` returns `false` (the line is **not regular**) if one of these fails at any station:

| Condition | Reason |
| --- | --- |
| $\mathbf b_i \cdot \mathbf t_i \gt 0.05\, h$ | the line must go forward along the reference line |
| $\lvert n_{i+1} - n_i \rvert \le 1.75\, h$ (`MAX_OFFSET_SLOPE`) | at most 60° to the reference line. Beyond it, three points no longer describe the line between them: the 3-point curvature reads a sideways step as an almost straight line |
| $\lvert \kappa_i \rvert \le \kappa_{\max}$ | turning limit of the car (section 4) |

The solver never accepts a line that is not regular.

### 3.5 Dense curve: the form for the check and for the display

Outside the solver a line is a **dense curve**: the closed cubic spline of section 2.2 through the points $\mathbf r_i$, resampled at $M_d$ equal arc-length samples (section 7.1). Each sample holds 5 numbers: $x, y, t_x, t_y, \kappa$ (`CurvatureLineSpec`, `kind: "curvature"`). The independent evaluator, the containment test, the drawing, the playback and the saved profiles all use this form. It is derived from the offsets; it is never optimised itself.

## 4. Vehicle model

Files: `src/model/contracts.ts` (`VehicleSettings`, `DEFAULT_VEHICLE`), `src/solver/lap-model.ts` (`dynamicsFromVehicle`).

The car is a point mass on a flat track with a quasi-steady force model. It has no yaw dynamics, no load transfer, no tire temperature, and no energy store. For the track limits it is a rectangle whose long axis is the tangent of the line.

### 4.1 Settings

| Setting | Symbol | Unit | Default car | Meaning |
| --- | --- | --- | ---: | --- |
| `massKg` | $m$ | kg | 770 | mass |
| `lengthM` | $L_v$ | m | 5.4 | rectangle length |
| `widthM` | $W_v$ | m | 1.9 | rectangle width |
| `safetyMarginM` | $\delta$ | m | 0 | added to each half dimension |
| `vMaxMps` | $v_{\max}$ | m/s | 97.5 | speed ceiling |
| `axPlus0` | $a_+$ | m/s² | 10.9 | traction limit at zero speed |
| `axMinus0` | $a_-$ | m/s² | 16.45 | braking limit at zero speed |
| `ay0` | $a_y$ | m/s² | 21.25 | lateral limit at zero speed |
| `ellipseP` | $p$ | - | 2 | exponent of the friction superellipse |
| `dragAreaM2` | $C_D A$ | m² | 1.07 | drag area |
| `downforceAreaM2` | $C_L A$ | m² | 2.18 | downforce area |
| `airDensity` | $\rho$ | kg/m³ | 1.225 | air density |
| `kappaMax` | - | 1/m | null | turning limit; null means one car length |
| `powerKw` | $P$ | kW | 553 | engine power limit; null means no limit |

The default car is a stand-in for a 2026 Formula 1 car in qualifying trim (section 10.1). A circuit uses the default car with its three grip values multiplied by the grip factor of the circuit (section 10.2).

### 4.2 Derived constants

With the standard gravity $9.80665$ m/s² (`GRAVITY`):

$$
c_D = \frac{\rho\, C_D A}{2 m}, \qquad
c_L = \frac{\rho\, C_L A}{2 m \cdot 9.80665}, \qquad
q_{\max} = v_{\max}^2, \qquad
\Pi = \frac{1000\, P}{m} \quad (\infty \text{ without a power limit}),
$$

$$
\ell = \frac{L_v}{2} + \delta, \qquad
b_v = \frac{W_v}{2} + \delta, \qquad
\kappa_{\max} = \texttt{kappaMax} \quad \text{or, if null,} \quad \frac{1}{L_v} .
$$

### 4.3 Force limits

At squared speed $q$ on a line of curvature $\kappa$:

- Drag deceleration: $c_D\, q$.
- Load factor (weight plus downforce, relative to weight): $\chi(q) = 1 + c_L\, q$.
- Longitudinal tire force per unit mass: $a_x + c_D\, q$, where $a_x = dv/dt = \tfrac12\, dq/ds$ is the acceleration of the car along the line and $s$ is the distance along the line.
- Lateral acceleration: $q\, \kappa$.

Limits:

$$
\left\lvert \frac{a_x + c_D\, q}{a_{\pm}\, \chi(q)} \right\rvert^p + \left\lvert \frac{q\, \kappa}{a_y\, \chi(q)} \right\rvert^p \le 1
\qquad (a_+ \text{ if the tire force points forward, else } a_-),
$$

$$
a_x + c_D\, q \le \frac{\Pi}{v}, \qquad v \le v_{\max}, \qquad \lvert \kappa \rvert \le \kappa_{\max} .
$$

The turning limit is needed because a point mass can slow to walking pace and pivot on the spot. The optimal line never comes near it; a line that is forced into a corridor can.

### 4.4 Speed cap of a point

The friction limit with zero longitudinal tire force gives the largest squared speed at curvature $\kappa$:

$$
q_{\text{cap}}(\kappa) = \frac{a_y}{\lvert\kappa\rvert - a_y c_L} \quad \text{if } \lvert\kappa\rvert \gt a_y c_L, \qquad q_{\text{cap}}(\kappa) = \infty \quad \text{else.}
$$

### 4.5 Net acceleration and braking

Two functions are used by the speed profiles of sections 7.2 and 8. With the remaining friction share

$$
\rho_f(q, \kappa) = \left( 1 - \left\lvert \frac{q\, \kappa}{a_y\, \chi(q)} \right\rvert^p \right)^{1/p} \quad (0 \text{ if the lateral share is 1 or more}),
$$

the largest net acceleration and the largest net braking at $(q, \kappa)$, with a drag multiplier $d$ (default 1), are

$$
f^+(q, \kappa) = \min\left( a_+\, \chi(q)\, \rho_f,\ \frac{\Pi}{\sqrt q} \right) - d\, c_D\, q, \qquad
f^-(q, \kappa) = a_-\, \chi(q)\, \rho_f + d\, c_D\, q .
$$

## 5. Optimisation problem

File: `src/solver/min-time.ts` (`solveMinTime`).

### 5.1 Unknowns

$2N$ unknowns: the offset $n_i$ and the squared speed $q_i$ of every station. The line and the speed profile are found together in one problem (direct transcription of the minimum-lap-time problem). The squared speed is used because the equation of motion is linear in it: $a_x = \tfrac12\, dq/ds$.

### 5.2 Quantities of one segment

For segment $i$ (station $i$ to $j = i+1$), with the drag multiplier $d_i$ (default 1):

$$
\bar q_i = \frac{q_i + q_j}{2}, \qquad
\bar\chi_i = 1 + c_L\, \bar q_i, \qquad
t_i = \frac{q_j - q_i}{2\, l_i} + d_i\, c_D\, \bar q_i ,
$$

$$
r_i = \frac{t_i}{a_{\pm}\, \bar\chi_i} \quad (a_+ \text{ if } t_i \ge 0, \text{ else } a_-), \qquad
u_i = \frac{q_i\, \kappa_i}{a_y\, (1 + c_L\, q_i)} .
$$

- $t_i$ is the longitudinal tire force per unit mass in the middle of the segment. Its first term is the acceleration $a_x$ for a constant acceleration between the two stations.
- $r_i$ is the share of the longitudinal limit that the segment uses.
- $u_i$ is the share of the lateral limit that station $i$ uses (with its sign).
- $\psi(x) = \lvert x \rvert^p$.

### 5.3 Objective

$$
F(n, q) = \sum_{i=0}^{N-1} \omega_i\, \frac{2\, l_i}{\sqrt{q_i} + \sqrt{q_j}} + \frac{W}{h} \sum_{i=0}^{N-1} (\kappa_j - \kappa_i)^2 .
$$

- The first sum is the lap time: a segment is driven at the mean of its two end speeds. $\omega_i$ is a weight per segment, 1 by default (only the overtake attempt of section 9.7 changes it).
- The second sum is the **curvature-rate regularizer**. It is the discrete form of $W \int (d\kappa/ds)^2\, ds$. $W$ = 300 s·m³ (`DEFAULT_CURVATURE_RATE_WEIGHT`). Without it the curvature chatters from station to station and the independent lap time is up to 2 % worse than the solver's own. Above about 1000 the smoothing itself costs lap time. At 300 it costs about 0.07 % of the lap time.

### 5.4 Constraints

All constraints are inequalities. The solver keeps every one strictly satisfied at every iterate.

| Name | Slack that must be positive | Count |
| --- | --- | ---: |
| Friction, start of segment $i$ | $s^A_i = 1 - \psi(r_i) - \psi(u_i)$ | $N$ |
| Friction, end of segment $i$ | $s^B_i = 1 - \psi(r_i) - \psi(u_j)$ | $N$ |
| Engine power (only with a power limit) | $s^P_i = \big( \Pi / \sqrt{\bar q_i} - t_i \big) / a_+$ | $N$ |
| Turning limit | $s^K_i = 1 - \kappa_i^2 / \kappa_{\max}^2$ | $N$ |
| Offset limits (stations that are not frozen) | $n_i - \text{lower}_i$ and $\text{upper}_i - n_i$ | $2N$ |
| Speed limits | $q_i - 1$ and $\hat q_i - q_i$ | $2N$ |

- $\hat q_i = \min(q_{\max},\ \text{speedLimit}_i)$. The lower limit `Q_MIN` = 1 m²/s² keeps the square roots defined.
- The friction limit is applied twice per segment: with the longitudinal force of the segment and the lateral force of each of its two ends.
- The division by $a_+$ gives the power slack the unit of a share, like the others.

### 5.5 Offset limits

`offsetBounds` gives the range of the car centre that keeps the vehicle rectangle inside the limits. A rectangle of half length $\ell$ that is tangent to a curve of curvature $\kappa$ has its corners $\tfrac12 \lvert\kappa\rvert \ell^2$ outside the curve. This applies once for the curved track limit and once for the curved line:

$$
\text{upper}_i = E^L_i - b_v - \tfrac12 \ell^2 \big( \max(0, -\kappa^c_i) + \max(0, -\kappa^p_i) \big) - \text{margin}^L_i
$$

$$
\text{lower}_i = -\Big( E^R_i - b_v - \tfrac12 \ell^2 \big( \max(0, \kappa^c_i) + \max(0, \kappa^p_i) \big) - \text{margin}^R_i \Big)
$$

- $\kappa^p_i$ is the curvature of a known line. Inside `solveMinTime` it is 0. The zone computations of section 9 use the curvature of the primary line.
- $\text{margin}^L_i$, $\text{margin}^R_i$ are extra clearances at the two limits, 0 by default. The check of section 7.4 sets them.
- If $\text{upper}_i - \text{lower}_i$ is below `MIN_BAND_M` = 0.02 m, both are set to their middle ± 0.01 m.
- **Corridor.** A solve can have corridor limits `offsetMin`, `offsetMax` per station. Let $\text{lower}^{\text{tr}}_i$, $\text{upper}^{\text{tr}}_i$ be the values above. Then $\text{upper}_i = \max\big(\text{lower}^{\text{tr}}_i + 0.02,\ \min(\text{upper}^{\text{tr}}_i, \text{offsetMax}_i)\big)$ and $\text{lower}_i = \min\big(\text{upper}^{\text{tr}}_i - 0.02,\ \max(\text{lower}^{\text{tr}}_i, \text{offsetMin}_i)\big)$. If the two corridor limits contradict each other, both go to their middle (kept inside the track) ± 0.01 m. So a corridor never moves the car off the track: where the two conflict, the track limit holds.

These limits are an estimate, not a guarantee. The guarantee comes from the containment test of section 7.3, which feeds the margins back.

### 5.6 Options of one solve

| Option (`MinTimeOptions`) | Effect |
| --- | --- |
| `initialOffsets` | start line (default: the reference line) |
| `marginLeft`, `marginRight` | $\text{margin}^L_i$, $\text{margin}^R_i$ of section 5.5 |
| `offsetMin`, `offsetMax` | corridor limits |
| `frozen` | stations whose offset stays at its start value |
| `segmentWeight` | $\omega_i$ |
| `dragScale` | $d_i$ |
| `speedLimit` | upper limit of $q_i$ per station |
| `curvatureRateWeight` | $W$ |
| `initialBarrier`, `finalBarrier`, `maxIterations` | $10^{-2}$, $10^{-9}$, 400 |
| `onIteration` | called after every accepted step; returning false stops the solve |

### 5.7 Nature of the problem

The problem is smooth and not convex (the curvature and the length are not convex in the offsets, and the power limit has negative curvature). The method finds a local optimum of the discretised problem. Section 12 gives the evidence that this optimum is the same from very different start lines.

## 6. Solution method

File: `src/solver/min-time.ts`. The method is a primal-dual interior-point method that keeps every iterate strictly feasible. Because there are no equality constraints, each Newton step needs only one symmetric positive definite band matrix.

### 6.1 Start line

`prepareStart` makes a line that is strictly inside the offset limits and is regular with a reserve.

For each inset $\epsilon$ = 0.05 m, then 0.005 m, then 0.0005 m (`START_INSETS`), until one succeeds:

1. $n$ = `initialOffsets`, or 0. Every station that is not frozen is clamped to $[\text{lower}_i + \epsilon_i,\ \text{upper}_i - \epsilon_i]$ with $\epsilon_i = \min\big(\epsilon,\ (\text{upper}_i - \text{lower}_i)/4\big)$.
2. Relaxation (`relaxStartLine`), in rounds:
   - A station is a **defect** if $\lvert n_{i+1} - n_i \rvert \gt 0.8 \cdot 1.75\, h$ or $\lvert\kappa_i\rvert \gt 0.8\, \kappa_{\max}$ (`START_LIMIT_SHARE` = 0.8).
   - No defect: the start line is ready.
   - Else all stations within $\max(8,\ \text{round}(40/h))$ stations of a defect become active (and stay active in later rounds). 100 sweeps follow, in alternating direction. In a sweep each active station that is not frozen gets
     $n_i \leftarrow \text{clamp}\Big( \dfrac{4 (n_{i-1} + n_{i+1}) - n_{i-2} - n_{i+2}}{6},\ \text{lower}_i + \epsilon_i,\ \text{upper}_i - \epsilon_i \Big)$.
     This is coordinate descent on $\sum_k (n_{k-1} - 2 n_k + n_{k+1})^2$: the line of least bending inside the limits.
   - After 150 rounds (`START_ROUNDS`) with a defect left, this inset fails.

If all three insets fail, the solve throws `no drivable start line inside the limits`. A start line without a defect is not changed by the relaxation. `hasDrivableStart` runs only this step and returns true or false.

### 6.2 Start speeds

The lap model of section 8 gives the greatest speed profile $q^{0}$ of the start line. If the start line is not regular or has no speed profile, the solve throws `initial path is not drivable`. Then, for the factor $\beta$ = 0.9, then $0.9 \cdot 0.85$, then $0.9 \cdot 0.85^2$, and so on while $\beta \gt 10^{-3}$:

$$
q_i = \max\big( 1.5,\ \min( 0.98\, \hat q_i,\ \beta\, q^0_i ) \big) .
$$

The first $\beta$ for which every slack of section 5.4 is positive gives the start point. If none does, the solve throws `no strictly feasible starting speed profile`.

### 6.3 Barrier problem and dual variables

Let $z = (n, q)$ be the vector of the unknowns, $s_k(z)$ the slacks of section 5.4, and $g_k = -s_k$. For a barrier parameter $\mu \gt 0$ the barrier function is

$$
B_\mu(z) = F(z) - \mu \sum_k \ln s_k(z) .
$$

Each slack has a dual variable $\lambda_k \gt 0$. At the start $\lambda_k = \mu / s_k$. The method follows the central path $\lambda_k s_k = \mu$ while $\mu$ goes from $10^{-2}$ to $\mu_{\text{final}} = 10^{-9}$.

The constraint count used below is $m_c = 2N$ (friction) $+\ N$ (power, if set) $+\ N$ (turning) $+\ 4N$ (limits).

### 6.4 Newton system

Linearise the perturbed optimality conditions $\nabla F + \sum_k \lambda_k \nabla g_k = 0$, $\lambda_k s_k = \mu$, and remove the dual steps. The result is one linear system for the primal step $\Delta z$:

$$
H\, \Delta z = -\nabla B_\mu(z), \qquad
H = \nabla^2 F + \sum_k \lambda_k \nabla^2 g_k + \sum_k \frac{\lambda_k}{s_k}\, \nabla g_k \nabla g_k^{\mathsf T}, \qquad
\nabla B_\mu = \nabla F + \sum_k \frac{\mu}{s_k} \nabla g_k .
$$

The right side is exact. $H$ is exact in the intermediate variables of a segment and approximate in the geometry (section 6.5). A point where the step is zero therefore satisfies the exact first-order conditions of the barrier problem; the approximation changes only the path to it.

### 6.5 Assembly per segment

Each segment $i$ has 5 intermediate variables and 6 local unknowns:

$$
\mathbf y = (q_i,\ q_j,\ l_i,\ \kappa_i,\ \kappa_j), \qquad
\mathbf z_{\text{loc}} = (n_{i-1},\ n_i,\ n_j,\ n_{j+1},\ q_i,\ q_j) .
$$

The Jacobian $J = \partial \mathbf y / \partial \mathbf z_{\text{loc}}$ (5 × 6) holds: 1 for $q_i$ and for $q_j$; the two length derivatives of section 3.3 in the row of $l_i$; the three curvature derivatives in the row of $\kappa_i$ and in the row of $\kappa_j$. The column of a frozen station is zero.

The terms that belong to segment $i$ are: its time, its regularizer term $(\kappa_j - \kappa_i)^2$, the friction slacks $s^A_i$, $s^B_i$, the power slack $s^P_i$, and the turning slack $s^K_i$. Let $f_i$ be the sum of the two objective terms. The code forms the exact gradient and the exact matrix in $\mathbf y$:

$$
\mathbf g_y = \nabla_y f_i + \sum_{k \in i} \frac{\mu}{s_k} \nabla_y g_k, \qquad
H_y = \nabla^2_y f_i + \sum_{k \in i} \left( \lambda_k \nabla^2_y g_k + \frac{\lambda_k}{s_k} \nabla_y g_k \nabla_y g_k^{\mathsf T} \right) .
$$

The segment adds $J^{\mathsf T} \mathbf g_y$ to $\nabla B_\mu$ and $J^{\mathsf T} H_y J + \Theta_i$ to $H$, at the rows and columns of its 6 local unknowns.

**Geometry approximation.** The exact Hessian also holds the second derivatives of $l_i$ and of the curvatures with respect to the offsets. The code handles them like this:

- The second derivatives of the curvatures are left out (as in a Gauss-Newton method).
- The second derivative of the length is kept as the **path tension** $\Theta_i$. Let $\vartheta_i = \partial F/\partial l_i + \sum_{k \in i} \lambda_k\, \partial g_k / \partial l_i$ (the derivative of the Lagrangian with respect to the segment length). If $\vartheta_i \gt 0$ and neither end of the segment is frozen, $\Theta_i$ has $\vartheta_i / l_i$ at the entries $(n_i, n_i)$ and $(n_j, n_j)$ and $-\vartheta_i / l_i$ at the entries $(n_i, n_j)$ and $(n_j, n_i)$. Else $\Theta_i = 0$. The exact second derivative of the length with respect to one offset is $\big(1 - (\partial l_i / \partial n)^2\big)/l_i$, which is at most $1/l_i$; the code uses $1/l_i$.

**Formulas in $\mathbf y$.** The entries are numbered 0 = $q_i$, 1 = $q_j$, 2 = $l_i$, 3 = $\kappa_i$, 4 = $\kappa_j$. $\mathbf e_{\bar q} = (\tfrac12, \tfrac12, 0, 0, 0)$ is the gradient of $\bar q_i$. In this list $l$, $t$, $\bar q$, $\bar\chi$, $\omega$, $d$ stand for the values of segment $i$.

*Segment time* $\tau = 2 \omega l / S$, with $S = v_i + v_j$:

$$
\frac{\partial \tau}{\partial q_i} = -\frac{\omega\, l}{S^2 v_i}, \qquad
\frac{\partial \tau}{\partial q_j} = -\frac{\omega\, l}{S^2 v_j}, \qquad
\frac{\partial \tau}{\partial l} = \frac{2 \omega}{S},
$$

$$
\frac{\partial^2 \tau}{\partial q_i^2} = \omega \left( \frac{l}{S^3 q_i} + \frac{l}{2 S^2 q_i v_i} \right), \qquad
\frac{\partial^2 \tau}{\partial q_i \partial q_j} = \frac{\omega\, l}{S^3 v_i v_j}, \qquad
\frac{\partial^2 \tau}{\partial q_i \partial l} = -\frac{\omega}{S^2 v_i}
$$

(and the same with $i$ and $j$ exchanged; the second derivative with respect to $l$ is 0).

*Regularizer* $\frac{W}{h} (\kappa_j - \kappa_i)^2$: the gradient is $-\frac{2W}{h}(\kappa_j - \kappa_i)$ at entry 3 and $+\frac{2W}{h}(\kappa_j - \kappa_i)$ at entry 4. The Hessian is $\frac{2W}{h}$ at $(3,3)$ and $(4,4)$ and $-\frac{2W}{h}$ at $(3,4)$ and $(4,3)$.

*Longitudinal share* $r = t / \Lambda$ with $\Lambda = a_\pm \bar\chi$:

$$
\nabla_y t = \left( -\frac{1}{2l} + \frac{d\, c_D}{2},\quad \frac{1}{2l} + \frac{d\, c_D}{2},\quad -\frac{q_j - q_i}{2 l^2},\quad 0,\quad 0 \right)
$$

$$
\nabla_y r = \frac{\nabla_y t}{\Lambda} - \frac{t\, c_L}{\Lambda\, \bar\chi}\, \mathbf e_{\bar q}
$$

$$
\nabla^2_y r = \frac{\nabla^2_y t}{\Lambda}
- \frac{c_L}{\Lambda\, \bar\chi} \left( \nabla_y t\, \mathbf e_{\bar q}^{\mathsf T} + \mathbf e_{\bar q}\, \nabla_y t^{\mathsf T} \right)
+ \frac{2\, t\, c_L^2}{\Lambda\, \bar\chi^2}\, \mathbf e_{\bar q} \mathbf e_{\bar q}^{\mathsf T}
$$

where $\nabla^2_y t$ has only the entries $(0,2) = \frac{1}{2 l^2}$, $(1,2) = -\frac{1}{2 l^2}$, $(2,2) = \frac{q_j - q_i}{l^3}$ and their mirror entries. The choice between $a_+$ and $a_-$ is taken as constant in the derivatives.

*Lateral share of one end* $u = q \kappa / (a_y \chi)$ with $\chi = 1 + c_L q$, where $q$ and $\kappa$ are the values of that end:

$$
\frac{\partial u}{\partial q} = \frac{\kappa}{a_y \chi^2}, \qquad
\frac{\partial u}{\partial \kappa} = \frac{q}{a_y \chi}, \qquad
\frac{\partial^2 u}{\partial q^2} = -\frac{2 c_L \kappa}{a_y \chi^3}, \qquad
\frac{\partial^2 u}{\partial q\, \partial \kappa} = \frac{1}{a_y \chi^2}, \qquad
\frac{\partial^2 u}{\partial \kappa^2} = 0 .
$$

*Friction constraint* $g = \psi(r) + \psi(u) - 1$ (for $s^A_i$ with the end $i$, for $s^B_i$ with the end $j$):

$$
\nabla_y g = \psi'(r) \nabla_y r + \psi'(u) \nabla_y u
$$

$$
\nabla^2_y g = \psi''(r) \nabla_y r \nabla_y r^{\mathsf T} + \psi'(r) \nabla^2_y r + \psi''(u) \nabla_y u \nabla_y u^{\mathsf T} + \psi'(u) \nabla^2_y u .
$$

with $\psi(x) = \lvert x\rvert^p$, $\psi'(x) = p\, \lvert x \rvert^{p-1}\, \text{sign}(x)$, $\psi''(x) = p (p-1) \max(\lvert x\rvert, 10^{-4})^{p-2}$. For $p = 2$ these are $x^2$, $2x$, $2$.

*Power constraint* $g = \big( t - \Pi\, \bar q^{-1/2} \big) / a_+$:

$$
\nabla_y g = \frac{1}{a_+} \left( \nabla_y t + \frac{\Pi}{2\, \bar q^{3/2}}\, \mathbf e_{\bar q} \right), \qquad
\nabla^2_y g = \frac{1}{a_+} \left( \nabla^2_y t - \frac{3\, \Pi}{4\, \bar q^{5/2}}\, \mathbf e_{\bar q} \mathbf e_{\bar q}^{\mathsf T} \right) .
$$

*Turning constraint* $g = \kappa_i^2 / \kappa_{\max}^2 - 1$: the gradient is $2 \kappa_i / \kappa_{\max}^2$ at entry 3 and the second derivative is $2 / \kappa_{\max}^2$ at $(3,3)$.

**Limits.** For each simple limit with the slack $s$ and the dual $\lambda$, $\lambda / s$ is added to the diagonal entry of its unknown. The right side of that unknown gets $\mu / s_{\text{low}} - \mu / s_{\text{high}}$. The row of a frozen offset gets 1 on the diagonal and 0 on the right side, so its step is 0.

### 6.6 Matrix structure and factorisation

A segment couples the stations $i-1$ to $i+2$, so an unknown is coupled only to unknowns at most 3 stations away. On a closed track this gives a cyclic band. A **folded station order** makes it a plain band:

- $\text{fold}(i) = 2 i$ for $i \lt \lceil N/2 \rceil$;
- $\text{fold}(i) = 2 (N - 1 - i) + 1$ for the other stations;
- the row of $n_i$ is $2\, \text{fold}(i)$ and the row of $q_i$ is $2\, \text{fold}(i) + 1$.

Two stations that are 3 apart are at most 6 apart in the folded order, so the matrix of size $2N$ has a half band width of 13 (`new BandMatrix(2 * n, 13)`). It is factored by a band Cholesky decomposition $H = C\, C^{\mathsf T}$. One iteration costs $O(N)$.

**Diagonal shift.** $H$ can fail to be positive definite. Then a relative shift $\varsigma$ is used: every diagonal entry $H_{kk}$ gets $\varsigma\, (\lvert H_{kk} \rvert + 10^{-12})$ added.

- $\varsigma$ starts at 0. If the factorisation fails, or $D \le 0$ (section 6.7), $\varsigma$ becomes `SHIFT_START` = $10^{-10}$, then 10 times larger per attempt, at most 30 attempts in one iteration. If all fail, the solve stops without convergence.
- $\varsigma$ is kept for the next iteration. After an accepted step: $\varsigma = 0$ if it was below $10^{-9}$, else it is divided by 10.
- After a failed line search: $\varsigma = 10^{-10}$ if it was 0, else it is multiplied by 100. If $\varsigma \gt 10^{8}$ the solve stops without convergence.
- The first shift must be this small. A larger shift stiffens the long-wave motion of the line, more on a finer mesh, and the solver then stops near its start line.

### 6.7 Barrier stages and the stop test

Let

$$
D = \nabla B_\mu^{\mathsf T}\, H^{-1}\, \nabla B_\mu = -\nabla B_\mu^{\mathsf T} \Delta z
$$

(the squared Newton decrement). $\tfrac12 D$ estimates how far $B_\mu(z)$ is above its minimum.

The **stage gap** is $G_\mu = 0.01\, \mu\, m_c$ (`CENTERING` = 0.01). The present stage ends when

$$
\tfrac12 D \le G_\mu \quad \text{and} \quad \big( \alpha_{\text{last}} \ge 0.9 \quad \text{or} \quad \tfrac12 D \le 0.1\, G_\mu \quad \text{or} \quad \text{the stage has 12 accepted steps} \big),
$$

where $\alpha_{\text{last}}$ is the length of the last accepted step (0 at the start of the solve, 1 at the start of each later stage). At the end of a stage:

- if $\mu \le \mu_{\text{final}}$: **converged**, stop;
- else $\mu \leftarrow \max(\mu_{\text{final}},\ 0.2\, \mu)$. The dual variables are kept. No step is taken in this iteration.

From $10^{-2}$ to $10^{-9}$ this gives 12 values of $\mu$. The duality gap at the end is about $\mu_{\text{final}}\, m_c$, which is below $10^{-4}$ s for every track of the catalog.

The solve also stops, without convergence, after 400 iterations (`maxIterations`), or when `onIteration` returns false.

### 6.8 Line search

1. Largest step: $\alpha = \min\big(1,\ 0.995 \times$ the step to the nearest offset limit or speed limit$\big)$ (`BOUNDARY_FRACTION`).
2. Trial point $z + \alpha\, \Delta z$. It is accepted if the trial line is regular (section 3.4), every slack is positive, and
   $B_\mu(z + \alpha \Delta z) \le B_\mu(z) - 10^{-4}\, \alpha\, D$.
3. Else $\alpha \leftarrow \alpha / 2$, at most 40 trials in all. If no trial is accepted, the iterate is restored and the shift grows (section 6.6).

### 6.9 Dual update

After an accepted step of length $\alpha$, each dual variable moves along its linearised complementarity condition and is then kept near the central path.

For a constraint of the first four rows of the table in section 5.4, with the old slack $s$, the new slack $s^+$, and the linearised change $\Delta g = \nabla g^{\mathsf T} \Delta z$ at the old point:

$$
\lambda \leftarrow \text{clamp}\left( \lambda + \alpha \left( \frac{\mu}{s} - \lambda + \frac{\lambda}{s}\, \Delta g \right),\quad 10^{-6}\, \frac{\mu}{s^+},\quad 10^{6}\, \frac{\mu}{s^+} \right) .
$$

For a simple limit the same formula holds with $\Delta g = -\Delta s$, where the slack change $\Delta s$ is $+\Delta n_i$ or $+\Delta q_i$ for a lower limit and $-\Delta n_i$ or $-\Delta q_i$ for an upper limit. The window factor is `DUAL_WINDOW` = $10^6$.

### 6.10 Result of one solve

`MinTimeResult`: the offsets, the squared speeds, the weighted time $\sum \omega_i \tau_i$ (without the regularizer), the number of iterations, `converged`, and the offset limits that were used.

## 7. Independent verification

Files: `src/solver/trajectory.ts` (`solveTrajectory`, `checkContainment`), `src/optimizer/profile.ts` (`evaluateProfile`).

A solve result is not trusted directly. `solveTrajectory` wraps the solve in a check that does not use the solver's own geometry or speed profile.

### 7.1 Dense curve

The offsets become a dense curve (section 3.5) with $M_d$ samples: $M_d$ is the first of 1024, 2048, 4096, 8192, 16384 with $L / M_d \le 0.9$ m (16384 if none qualifies; `denseSampleCount`). That is 2048 on the lab tracks and 4096 or 8192 on the circuits. Each sample also keeps its fractional station index.

### 7.2 Independent speed profile and lap time

`evaluateProfile(line, vehicle, M_d)` works on the dense samples. It shares the vehicle equations of section 4 with the solver, and nothing else.

- **Edge** $k$ (sample $k$ to $k+1$): its length $l^d_k$ is the chord between the two samples; its curvature is $\hat\kappa_k = \max(\lvert\kappa_k\rvert, \lvert\kappa_{k+1}\rvert)$ (the larger value: conservative).
- **Cap** of sample $k$: with $\check\kappa_k = \max(\hat\kappa_{k-1}, \hat\kappa_k)$, $q_k \le \min\big(q_{\max},\ q_{\text{cap}}(\check\kappa_k)\big)$. If the user set `kappaMax` and $\check\kappa_k$ is above it, the cap is 0.
- **Start:** every $q_k$ at its cap. Then at most 256 passes. Each pass has a forward sweep and a backward sweep:
  - forward, $k = 0 \dots M_d - 1$: $q_{k+1} \leftarrow \min\big(q_{k+1},\ R^+(q_k,\ q_{k+1})\big)$
  - backward, $k = M_d - 1 \dots 0$: $q_k \leftarrow \min\big(q_k,\ R^-(q_{k+1},\ q_k)\big)$
  - The passes stop when the largest change $\lvert \text{change of } q \rvert / (1 + q)$ of a pass is below $10^{-8}$.
- **Reach.** $R^+(q_0, c)$ is $c$ if $c \le q_0$; else it is the largest $x \in [0, c]$ with $x \le q_0 + 2\, l^d_k\, f^+\big(\tfrac12 (q_0 + x),\ \hat\kappa_k\big)$, found by 20 bisection steps (the feasible end is returned; 0 if $x = 0$ is not feasible). $R^-$ is the same with $f^-$. The functions $f^+$, $f^-$ are those of section 4.5 with $d = 1$.
- **Lap time:** $T = \sum_k 2\, l^d_k / (v_k + v_{k+1})$.

$T$ is the **reported lap time** of every line.

Each sample also gives a profile node (`ProfileNodeJson`): parameter $64 k / M_d$, distance, time, $q$, acceleration $(q_{k+1} - q_k)/(2\, l^d_k)$, curvature $\kappa_k$, and the friction use $\big( u_x^p + u_y^p \big)^{1/p}$ with $u_x = \lvert a_x + c_D q \rvert / (a_\pm \chi)$ and $u_y = \lvert q \kappa \rvert / (a_y \chi)$.

What makes this check independent of the solver:

| | Solver (sections 5, 6) | Check (this section) |
| --- | --- | --- |
| Geometry | 3-point length and curvature on $N$ stations | $C^2$ spline through the stations, $M_d$ samples (1.5 to 3 times finer) |
| Curvature on an edge | each end with its own value | the larger of the two ends |
| Speed profile | unknowns of the optimisation | forward and backward reach, bisection |
| Regularizer | in the objective | none |

### 7.3 Containment of the vehicle rectangle

`checkContainment` tests the two long sides of the rectangle at every dense sample. For a sample at $\mathbf p$ with the unit tangent $\mathbf t$ and the left normal $\boldsymbol\nu$, the 10 test points are

$$
\mathbf p + \phi\, \ell\, \mathbf t \pm b_v\, \boldsymbol\nu, \qquad \phi \in \lbrace -1,\ -\tfrac12,\ 0,\ \tfrac12,\ 1 \rbrace .
$$

Each test point is located relative to the reference line (`locate`):

- Search the 13 chords $\mathbf c_a \to \mathbf c_{a+1}$ around the station of the sample ($a$ from 6 before to 6 after) for the nearest point, with the chord parameter $\theta \in [0, 1]$.
- Station of the test point: $a + \theta$. Offset of the test point: the signed distance to the chord (left positive) minus the chord sagitta $\tfrac12\, \bar\kappa\, \theta (1 - \theta)\, \lVert \mathbf c_{a+1} - \mathbf c_a \rVert^2$, where $\bar\kappa$ is the linear interpolation of $\kappa^c$ along the chord.

With the limits interpolated linearly along the chord, the clearances are $E^L - \text{offset}$ and $E^R + \text{offset}$.

- `minClearanceM` is the smallest clearance of all test points. A negative value means that the rectangle leaves the limit.
- The largest miss (negative clearance) per side is recorded at the station nearest to the sample (`missLeft`, `missRight`).

### 7.4 Margin loop

`solveTrajectory` repeats the solve until the rectangle is contained. Rounds 0 to 6 (`MAX_TIGHTENING_ROUNDS`):

1. Solve with the present margins (start: the given margins, or 0).
2. Dense curve, containment test. If `minClearanceM` $\ge 0$, or this is round 6: finish.
3. For each side and each station $i$ with a miss $\text{miss}_i \gt 0$: the full push is $1.25\, \text{miss}_i + 0.002$ m. It applies to the stations within 3 of $i$ and falls off beyond them by `MARGIN_TAPER` = 0.1 m per metre of track. The margin of a station grows by the largest push that reaches it.
4. From round 2 on, a miss is "stubborn": the car misses with a corner while its centre is clear of the limit. The push of a station then also includes the present distance of the line from the track limit, so the limit moves to the line first. The margins are then made free of steps: no station is more than $0.1\, h$ below a neighbour.

If a repeat solve throws (the margins leave no drivable start line), the last line is returned; it is then not verified.

On all 31 catalog tracks the loop ends with a contained line. The largest margin is 0.02 to 0.52 m (section 12).

### 7.5 Verified

A trajectory is **verified** only if all three hold (`Trajectory.verified`):

1. the last solve converged (section 6.7);
2. `minClearanceM` $\ge 0$ (section 7.3);
3. $\lvert T - T_{\text{solver}} \rvert \le 0.005\, T$ (`LAP_AGREEMENT`), where $T$ is the lap time of section 7.2 and $T_{\text{solver}}$ is the solver's own time (section 6.10).

The third test fails for a line that the dense curve cannot follow as the solver assumed, for example a line with a sideways step.

`Trajectory` holds: the offsets, the dense curve, the independent profile, `minClearanceM`, `solverLapTime`, the total iterations, the solve time, `verified`, and the final margins. The solves of section 9 reuse the margins of the primary line, so they start with limits that already passed the test.

## 8. Lap model on the stations

File: `src/solver/lap-model.ts` (`LapModel.solveSpeed`, `evaluate`, `stationTimes`).

This is the greatest speed profile of a fixed line on the solver grid, with the geometry of section 3. It gives the start speeds (section 6.2) and the speed state of a line for the analysis (section 9).

- **Cap:** $q_i \le \min\big(\hat q_i,\ q_{\text{cap}}(\kappa_i)\big)$.
- **Start:** every $q_i$ at its cap. The sweeps start at the station with the lowest cap. At most 64 sweeps, each forward and then backward. With the segment curvature $\bar\kappa_i = \tfrac12 (\kappa_i + \kappa_j)$ and the functions of section 4.5 with $d = d_i$:
  - forward: $q_j \leftarrow \min\big(q_j,\ x\big)$, where $x$ is the largest value in $[0, q_j]$ with $x \le q_i + 2\, l_i\, f^+\big(\tfrac12 (q_i + x),\ \bar\kappa_i\big)$;
  - backward: $q_i \leftarrow \min\big(q_i,\ x\big)$, where $x$ is the largest value in $[0, q_i]$ with $x \le q_j + 2\, l_i\, f^-\big(\tfrac12 (q_j + x),\ \bar\kappa_i\big)$.
- The root $x$ is found by a guarded Newton iteration in its bracket (at most 60 steps; bisection when a Newton step leaves the bracket).
- The sweeps stop when no value changes by more than $10^{-12}(1 + q)$. No convergence in 64 sweeps means "not drivable".
- **Lap time:** $\sum_i 2 l_i / (v_i + v_j)$, or $\infty$ if the line is not regular or not drivable. `stationTimes` gives the elapsed time at every station.

## 9. Derived lines and overtake analysis

File: `src/solver/analysis.ts`. The optimal line of sections 5 to 7 is the **primary line**, with the offsets $n^P_i$ and the squared speeds $q^P_i$. Everything in this section starts from it.

### 9.1 Speed state of a line

`lineState` evaluates a line with the lap model of section 8 and adds two values:

- the backward tire force of segment $i$: $-t_i$ (section 5.2);
- the lateral share of station $i$: $\lvert u_i \rvert$.

### 9.2 Corners

`detectCorners` works on the reference line, not on a driven line.

- A station is "turning" if $\lvert \kappa^c_i \rvert \ge 1/400$ per metre (`CORNER_RADIUS_M` = 400), with the sign of $\kappa^c_i$.
- A corner is a run of turning stations of one sign. A gap of up to 12 m inside a run is bridged.
- Turned angle: $\sum \kappa^c_i\, h$ over the run. A run below 8° is dropped.
- Apex: the station of the run with the largest $\lvert\kappa^c\rvert$. Direction: L for positive curvature, R for negative.
- Names: each official turn of the circuit goes to the nearest corner within 80 m. A corner with several turns is named like "T10-11". A corner without one is named "kink" with its distance. A track without a turn list numbers its corners T1, T2, and so on.

### 9.3 Braking zones and their corners

- **Braking zone** (`brakingZones`): a run of segments with $-t_i \gt 2$ m/s² (`BRAKING_THRESHOLD`). Gaps up to 6 m are bridged; a zone shorter than 10 m is dropped.
- **Owner** (`cornerBraking`): a zone belongs to the corner that holds the end of the zone, or else to the nearest corner that starts within 60 m after it. A corner keeps only its longest zone.
- **Brake onset** of a corner: the first station of its zone, or the first station of the corner if it has no zone.
- Per corner: speed at brake onset, lowest speed in the corner, braking distance before and inside a corner, lateral share at brake onset and its mean over the zone.
- **Follow-on corner** (`followOn`): its braking starts within 30 m after the end of the previous braked corner (a chicane exit). It is not a separate place to pass.

### 9.4 Side-by-side zone and squeeze point

`sideBySideZone` finds the stretch before a corner where a second car fits beside the primary line, on the inside of the corner (default) or on the outside.

- Offset limits of section 5.5 with $\kappa^p$ = the curvature of the primary line, without margins.
- Distance of the two car centres: $\Delta_c = 2 b_v + 0.3$ m (the side gap `sideGapM` = 0.3 m).
- Free width beyond that distance, for a second car on the left: $\text{free}_i = \text{upper}_i - (n^P_i + \Delta_c)$; on the right: $\text{free}_i = (n^P_i - \Delta_c) - \text{lower}_i$.
- **Turn room.** A second car beside the primary line moves toward the track edge as fast as the primary line does. It must still be able to turn parallel to the edge within its lateral grip. With the closing angle $\alpha_c$, $\tan\alpha_c = \max(0,\ \text{free}_i - \text{free}_{i+1}) / h$, and the smallest turn radius at the primary speed $R_i = q^P_i / \big(a_y\, \chi(q^P_i)\big)$, the car needs
  $\text{turn}_i = R_i\, (1 - \cos\alpha_c) = R_i \left( 1 - \dfrac{1}{\sqrt{1 + \tan^2\alpha_c}} \right)$
  (`TURN_ROOM_FACTOR` = 1 multiplies this value).
- $\text{room}_i = \text{free}_i - \text{turn}_i$.
- The zone exists only if $\text{room} \ge 0.3$ m (`MIN_ROOM_M`) at brake onset. It then grows backward while the room holds, at most 60 m before brake onset and not before the end of the previous corner. It grows forward while the room holds, at most to the apex.
- The last station of the zone is the **squeeze point**.

### 9.5 Corridor of a zone

`applyZone` turns a zone into corridor limits for a second car:

- In the zone the car keeps the distance $\min\big(\Delta_c,\ \max(0,\ w_f - 0.1)\big)$ from the primary line, on its side, where $w_f$ is the full width between the primary line and the offset limit of that side. Over the 40 m before the zone the first term rises linearly from 0 to $\Delta_c$; the second term applies there too.
- From the squeeze point to the apex the car **holds the inside**: it may not cross the primary line to the far side by more than 0.5 m (`HOLD_TOLERANCE_M`).
- After the apex only the track limits apply.

### 9.6 Secondary (inside) line

`solveSecondaryLine`: the fastest lap of a car that stays inside the primary line in every side-by-side zone.

1. For every corner with a braking zone that is not a follow-on corner: the inside zone of section 9.4.
2. A zone is kept only if the corridor with this zone still holds a drivable start line (`hasDrivableStart`, section 6.1, started from the primary line). Else the corner has no line for a second car.
3. One `solveTrajectory` with the corridor of all kept zones, the margins of the primary line, and the primary line as the start.

### 9.7 Overtake attempt and attack line

`analyzeOvertake` for one corner. Both cars are equal. The leader drives the primary line.

- **Zone:** the inside zone; if there is none, the outside zone. Without a zone there is no attempt.
- **Window.** Start: the station of the lowest primary speed between 150 m and 1200 m before brake onset (the search ends where $q^P$ is 30 % above that lowest value and more than 300 m are covered). End: 250 m after the corner end.
- **Problem of the attacker** (one `solveMinTime`, started from the primary line, with the margins of the primary line):
  - all stations outside the window, and the first and the last station of the window, are frozen on the primary line;
  - corridor of section 9.5;
  - slipstream: $d_i = 0.8$ (`towDragFactor`) on the segments from the window start to the zone start;
  - the attacker starts at the leader's speed: $q \le q^P$ at the window start;
  - $\omega_i = 1$ up to the squeeze point and $\omega_i = 0.05$ (`exitWeight`) from there to the window end. So the solver finds the line that reaches the squeeze point first and still stays on the track after it.
- **Result.** The attack line is evaluated with the lap model of section 8 (with the same $d_i$ and speed limit). Let $\Delta t_A$ and $\Delta t_L$ be the times of the attacker and of the leader from the window start to the squeeze point. The attacker may trail by $t_{\text{claim}} = 1.5\ \text{m} / v^P_{\text{squeeze}}$ (`claimLagM` = 1.5 m) and still claim the corner.

$$
t_{\text{crit}} = \Delta t_L + t_{\text{claim}} - \Delta t_A .
$$

$t_{\text{crit}}$ is the **critical gap**: the largest time gap at the window start from which an equal car is alongside at the squeeze point. An attempt from the set gap (0.3 s by default) succeeds if the gap is not above $t_{\text{crit}}$. An attempt whose solve did not converge counts as "no line".

- **Required advantage.** If the equal car fails, the attempt is repeated with a better attacker: $a_+, a_-, a_y, P$ times $(1 + \eta)$. First $\eta = 0.12$ (`maxAdvantage`); if that succeeds, 4 bisection steps find the smallest $\eta$ that succeeds. The same $\eta$ is also given as lap time gained on the primary line.
- **Attack line as a run line.** The interface can drive the attack line of the equal-car attempt. Its profile is `evaluateProfile` of that path for the car alone: no slipstream, no leader.

### 9.8 Real-line run

A circuit can hold the **real line**: the driven line of the 2026 qualifying as one offset per outline point (section 10.4). `realLineOffsets` interpolates it to the stations by the share of the lap.

The model car cannot drive the real line point by point: the data is good to about 0.5 m in position and useless in curvature, and such a lap is 60 to 110 % slower than the optimal lap. `solveRealLine` therefore solves:

1. $\bar n_i$ = the real offset clamped into the offset limits of section 5.5.
2. For the tolerance 0.5 m, then 1 m (`REAL_LINE_TOLERANCES_M`): `solveTrajectory` with the corridor $[\bar n_i - \text{tolerance},\ \bar n_i + \text{tolerance}]$, started from the primary line. The first verified result is the real-line run.

Without the start from the primary line, 7 circuits have no drivable start line. The lap of the run is 1.1 s (Hungaroring) to 12 s (Baku, Madring) slower than the optimal lap. This number measures how well the mapped track agrees with the driven line.

### 9.9 Expected passes

`expectedPasses` gives the expected on-track passes per race at a corner (section 10.3):

$$
\exp\left( -5.92 + 0.01\, t_{\text{crit}} + 2.18\, \frac{v_e}{100} + 0.64\, \frac{v_e - v_{\min}}{100} \right)
$$

with $t_{\text{crit}}$ in seconds (at least $-0.5$; $-0.5$ if there is no zone), the speed at brake onset $v_e$ and the lowest corner speed $v_{\min}$ in km/h (`PASS_MODEL`).

`assignPasses` places the real passes of a race: a pass at a lap distance belongs to the corner apex with the smallest distance ahead of it, in the range from 120 m behind the pass to 600 m ahead of it.

In the interface a corner is a main overtaking place at 10 or more passes per race and an occasional place at 4 to 9. The real count decides where race data exists; the expectation decides elsewhere.

### 9.10 Maneuver loop

File: `src/solver/overtake-demo.ts`. The loop animates the leader and the attacker of section 9.7 from their station times. The solver does not model contact between cars. The loop adds two rules, for the animation only:

- Where the two paths are less than a car width plus 0.15 m apart, the car behind stays one car length plus 1 m behind.
- The car that does not own the corner at the squeeze point gives way: it falls back over the shared braking distance (at least 60 m) and follows through the corner.

The attacker owns the corner if it reaches the squeeze point no later than the leader plus $t_{\text{claim}}$. That is the criterion of section 9.7, so the loop and the analysis agree by construction. Two start gaps are offered: 0.02 s inside the critical gap (the pass) and 0.15 s outside it (the attempt that falls short).

## 10. Calibration of the constants

The constants of the car, the circuits and the pass model come from data of the 2026 season (OpenF1). The tools are in `tools/`. The raw data is not in the repository; the results are in `tracks/source/` and in the code.

### 10.1 Car (`tools/calibrate-vehicle.ts`)

Input: the speed and position trace of the pole lap of 11 circuits with measured geometry (Austin, Hungaroring, Mexico City, Montreal, Monza, Sepang, Shanghai, Silverstone, Spa, Spielberg, Suzuka).

Fitted: $a_+$, $a_-$, $a_y$, $C_D A$, $C_L A$, $P$. Fixed: mass, size, $v_{\max}$ (highest pole-lap speed of 2026, 351 km/h), $p = 2$.

One round:

1. Solve the optimal line of each circuit with the present car.
2. Keep the lines fixed. Search the car (Nelder-Mead in the logarithms of the 6 values, first step 0.08, 600 evaluations) for the least mean over the circuits of:
   - the mean squared difference between the model speed and the real speed at 1024 points of equal distance, each weighted by $1/v$ (so every second of the lap counts equally);
   - plus the mean squared difference of the corner minimum speeds (a real minimum is the lowest speed within 150 m and below 300 km/h; the model minimum is taken within 75 m of it);
   - plus the squared difference of the top speeds.

   For every trial car, each circuit gets the grip factor that makes its lap time on the fixed line equal to the pole lap.
3. Go half of the way (in the logarithms) to the fitted car. Scale the grip factors to a median of 1; the scale goes into the car.

The result is the car with the least objective on its own optimal lines. The corner term separates tire grip from downforce, and the top-speed term separates power from drag; the trace alone does neither well.

### 10.2 Grip factor of a circuit (`tools/calibrate-circuits.ts`)

A circuit uses the default car with $a_+$, $a_-$, $a_y$ multiplied by one **grip factor** $f_g$ (`circuitVehicle`). $f_g$ makes the model lap equal to the 2026 pole lap. From $f_g = 1$:

$$
f_g \leftarrow \text{clamp}\left( f_g \left( \frac{T_{\text{model}}}{T_{\text{pole}}} \right)^{1/0.45},\quad 0.75,\quad 1.1 \right)
$$

at most 8 times, until the two laps agree within 0.02 s. $f_g$ is stored with 3 decimals in `tracks/source/calibration.json`. A circuit without a dry 2026 pole lap gets the median factor. The factor absorbs surface grip and everything that the flat point-mass model leaves out; it is not a measured grip level.

### 10.3 Pass model (`tools/calibrate-overtakes.ts`)

- **Real passes.** From the position changes of each race the tool keeps the on-track passes. It removes the first lap, pit-stop windows, safety-car, virtual-safety-car and red-flag periods, cars more than 12 % off their own median pace, and changes where the passing car was not on the same lap and within 3 s at the previous timing line. A pass is placed on the lap by its share of the lap time, mapped to the station of the model line with the same time share.
- **Regression.** A Poisson regression of the real count per corner on $\big(1,\ t_{\text{crit}},\ v_e/100,\ (v_e - v_{\min})/100\big)$, solved by Newton steps with a ridge of 0.5 on the three slopes. The data is 157 corners of 20 races.
- **Check.** Leave one track out: rank correlation 0.68, mean absolute error 3.0 passes per corner. The speed at brake onset carries most of the signal. The critical gap carries none (coefficient 0.01 per second).

### 10.4 Real line (`tools/fit-real-lines.ts`)

Input: the position trace (about 4 samples per second) of the fastest qualifying lap of up to 8 drivers within 1.5 % of the fastest lap.

1. One rigid map (rotation and shift, mirror if that fits better, **no scale**) places all laps on the centerline: first with pairs at the same share of the lap, then 12 refinements with the nearest centerline point of each sample. Three free values cannot bend the driven line toward the centerline.
2. Each sample is projected on the centerline: lap distance and left offset.
3. The real offset at a centerline point is the value there of a parabola fitted to the samples near it (weighted least squares, tricube weights, window ± 12 m, doubled until 12 samples are found). Samples further than 4 median deviations from the median of the neighbourhood get no weight.

Output: `tracks/source/real-lines-2026.json`, one offset per outline point.

### 10.5 Edge correction (`tools/fit-track-edges.ts`)

The mapped edges are corrected with the real line; the centerline points do not move.

1. **Sideways shift, width unchanged.** At each station, over the lap within 100 m of it: let $o_L$ be the largest value of (real offset − upper limit) and $o_R$ the smallest value of (real offset − lower limit). The shift is $\tfrac12 (o_L + o_R)$ (equal room on both sides) times $\min(1,\ \text{used band} / \text{mean room})$. It is smoothed along the lap with a Gaussian of 50 m. Both edges stay at least $b_v + 0.3$ m from the centerline.
2. **More width.** Where the real car is still outside a limit, that edge moves out (the need, spread over ± 10 m and averaged).

Each step is kept only at the largest share (1, 0.75, 0.5, 0.25, 0) for which `solveTrajectory` verifies the corrected track. The correction never makes a track narrower and does not use the optimal line. The Madring is excluded. Output: `tracks/source/edge-corrections-2026.json`.

### 10.6 Circuit outline (`tools/build-circuits.mjs`)

Source: centerline points with edge distances (`tracks/source/<id>.csv`).

1. Resample at 2 m (linear).
2. `relaxTightCorners`: where the 3-point radius is below $\max(7,\ \texttt{minRadiusM},\ \text{inside edge distance} + 1.5)$ m, the points within 5 points of that place are moved toward the mean of their neighbours, until no such place is left. Otherwise the inner track edge would fold over itself.
3. Resample at 4 m. These points are the outline.
4. Add the edge correction of section 10.5, the kerb allowance (0.5 m, `KERB_M`, or `kerbAllowanceM` of the circuit), the grip factor, the real line, and the real passes. Write `src/model/circuit-data.ts`.

The Madring has its own preparation: resampling at 2 m, 6 binomial smoothing passes (a blur of about 3.5 m), and a width table per turn.

## 11. Table of constants

| Constant | Value | File | Section |
| --- | ---: | --- | --- |
| station spacing | 1 m (lap below 2500 m), else 2 m | `track-model.ts` `solverStepM` | 2.4 |
| smallest station count | 64 | `track-grid.ts` | 2.4 |
| lab outline points | 4096 | `track-model.ts` | 2.1 |
| `MAX_OFFSET_SLOPE` | 1.75 | `lap-model.ts` | 3.4 |
| forward progress floor | $0.05\,h$ | `lap-model.ts` | 3.4 |
| `GRAVITY` | 9.80665 m/s² | `contracts.ts` | 4.2 |
| `DEFAULT_CURVATURE_RATE_WEIGHT` | 300 s·m³ | `min-time.ts` | 5.3 |
| `Q_MIN` | 1 m²/s² | `min-time.ts` | 5.4 |
| `MIN_BAND_M` | 0.02 m | `min-time.ts` | 5.5 |
| `START_INSETS` | 0.05, 0.005, 0.0005 m | `min-time.ts` | 6.1 |
| `START_LIMIT_SHARE`, `START_ROUNDS` | 0.8, 150 | `min-time.ts` | 6.1 |
| start speed factor | 0.9, then × 0.85 per trial | `min-time.ts` | 6.2 |
| barrier: first, final, stage factor | $10^{-2}$, $10^{-9}$, 0.2 | `min-time.ts` | 6.3, 6.7 |
| `maxIterations` | 400 | `min-time.ts` | 6.7 |
| half band width | 13 | `min-time.ts` | 6.6 |
| `SHIFT_START` | $10^{-10}$ | `min-time.ts` | 6.6 |
| `CENTERING` | 0.01 | `min-time.ts` | 6.7 |
| `BOUNDARY_FRACTION` | 0.995 | `min-time.ts` | 6.8 |
| line search: decrease factor, trials | $10^{-4}$, 40 | `min-time.ts` | 6.8 |
| `DUAL_WINDOW` | $10^{6}$ | `min-time.ts` | 6.9 |
| dense spacing | at most 0.9 m; 1024 to 16384 samples | `trajectory.ts` | 7.1 |
| profile: passes, tolerance, bisections | 256, $10^{-8}$, 20 | `optimizer/profile.ts` | 7.2 |
| side test points | 5 per side | `trajectory.ts` | 7.3 |
| `MAX_TIGHTENING_ROUNDS` | 6 | `trajectory.ts` | 7.4 |
| margin push | $1.25 \times \text{miss} + 0.002$ m | `trajectory.ts` | 7.4 |
| `MARGIN_TAPER` | 0.1 m per m | `trajectory.ts` | 7.4 |
| `LAP_AGREEMENT` | 0.005 | `trajectory.ts` | 7.5 |
| lap model: sweeps, tolerance | 64, $10^{-12}$ | `lap-model.ts` | 8 |
| `CORNER_RADIUS_M` | 400 m | `analysis.ts` | 9.2 |
| corner gap, smallest angle, turn-name reach | 12 m, 8°, 80 m | `analysis.ts` | 9.2 |
| `BRAKING_THRESHOLD` | 2 m/s² | `analysis.ts` | 9.3 |
| braking gap, shortest zone | 6 m, 10 m | `analysis.ts` | 9.3 |
| zone owner reach, follow-on distance | 60 m, 30 m | `analysis.ts` | 9.3 |
| `DEFAULT_OVERTAKE` | gap 0.3 s, tow drag factor 0.8, side gap 0.3 m, claim lag 1.5 m, largest advantage 0.12, exit weight 0.05 | `analysis.ts` | 9.4, 9.7 |
| `MIN_ROOM_M`, `TURN_ROOM_FACTOR`, `HOLD_TOLERANCE_M` | 0.3 m, 1, 0.5 m | `analysis.ts` | 9.4, 9.5 |
| zone lead, corridor ramp | 60 m, 40 m | `analysis.ts` | 9.4, 9.5 |
| attempt window | 150 to 1200 m before brake onset; 250 m after the corner | `analysis.ts` | 9.7 |
| `REAL_LINE_TOLERANCES_M` | 0.5 m, 1 m | `analysis.ts` | 9.8 |
| `PASS_MODEL` | −5.92, 0.01, 2.18, 0.64 | `analysis.ts` | 9.9 |
| pass reach | 120 m behind to 600 m ahead | `analysis.ts` | 9.9 |
| main place, occasional place | 10, 4 passes per race | `main.ts` | 9.9 |
| `FOLLOW_GAP_M`, side clearance | 1 m, 0.15 m | `overtake-demo.ts` | 9.10 |
| `KERB_M` | 0.5 m | `tools/build-circuits.mjs` | 10.6 |

## 12. Measured behaviour

Measured on 2026-11-28 with the code of this document, each track with its own car (lab tracks: the default car; circuits: the default car with the grip factor).

**All 31 catalog tracks:** verified. 75 to 207 iterations in total (the repeat solves of section 7.4 included), 0.14 to 1.1 s on the development machine. The solver's own lap time differs from the reported lap time by at most 0.14 %.

| Lab track | $L$ (m) | $N$ | Iterations | Solver lap (s) | Reported lap (s) | Largest margin (m) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Azure Switchback | 1177.0 | 1177 | 207 | 28.240 | 28.256 | 0.025 |
| Silver Delta | 955.3 | 955 | 76 | 20.116 | 20.111 | 0.042 |
| Emerald Crown | 1113.8 | 1114 | 85 | 25.371 | 25.372 | 0.040 |
| Crimson Mesa | 1318.7 | 1319 | 75 | 31.612 | 31.633 | 0.030 |
| Harbor Coil | 1122.6 | 1123 | 174 | 25.653 | 25.654 | 0.021 |
| Sunset Ribbon | 1273.3 | 1273 | 121 | 27.939 | 27.948 | 0.352 |

The circuit laps are in the table of `README.md` (section "Circuits"). They match the 2026 pole laps within 0.04 s because of the grip factor.

**How close to the optimum.** Measured on Azure Switchback with a lab car (900 kg, tire grip 0.61 g forward, 1.43 g braking, 1.53 g lateral, no power limit; lap 34.618 s):

| Test | Result |
| --- | --- |
| Seven different start lines, and the result of a population search as an eighth start | the same lap within 1 ms |
| Mesh of 2 m, 1 m, 0.5 m, 0.25 m | 34.618 s, 34.618 s, 34.659 s, 34.698 s: a finer mesh gives no faster lap |
| $W$ = 300, 100, 30, 3 | 34.618 s, 34.605 s, 34.598 s, 34.593 s: the smoothing costs about 0.07 % |
| 1080 random smooth changes of the line (5 to 160 m wide, up to 0.5 m) | 14 are faster on the lap model, by 0.5 ms at most |
| Smooth waves added on the 280 m base straight | every wave is slower |

The unit tests repeat the first two tests on the lab tracks (`tests/unit/solver.test.ts`).

## 13. Known limits

- **Local optimum.** The method does not prove a global optimum. The evidence of section 12 is empirical.
- **Mesh.** A mesh finer than 0.5 m converges more slowly and less reliably.
- **Approximate Hessian.** The second derivatives of the curvature are left out (section 6.5). This costs iterations, not accuracy.
- **Point mass, flat track.** No elevation, no banking, no load transfer, no yaw dynamics. The tangent of the line is the heading of the rectangle.
- **Constant power.** No energy store: the real 2026 car is faster out of a corner and loses 30 to 40 km/h to energy recovery at the end of a long straight.
- **Containment is sampled.** The test uses 10 points per dense sample at a spacing of at most 0.9 m. It is not an interval proof.
- **Geometry of the circuits.** Centerlines come from maps and many edge distances are assumed. The real-line run of section 9.8 shows the error per circuit. The Madring is the worst case: its mapped Turn 5 is too open.
- **Second car.** The analysis has no contact, no defending line, and no dirty-air loss in corners. The expected passes come from a regression, not from the dynamics.

## Appendix A. Lab tracks: Pythagorean-hodograph centerline

Files: `src/model/catalog.ts`, `src/renderer/ph-tessellate.ts`. A lab track or a custom track is an analytic closed curve with a constant distance to each edge. The solver sees only its outline (section 2.1). This appendix defines the curve. Its symbols are used only here.

### A.1 Curve

Points of the plane are complex numbers $\zeta = x + \mathrm i\, y$. The curve parameter is $\tau \in [0, 64)$. There are 128 **spans** of width $\tfrac12$: span $e$ covers $\tau \in [\tfrac12 e,\ \tfrac12 (e+1)]$ with the local parameter $\nu \in [0, 1]$. The curve passes through 64 **gates**; gate $k$ is at $\tau = k$, the start of span $2k$.

The curve is defined by its hodograph, the square of a complex quadratic B-spline $w$ (the **preimage**):

$$
\frac{d\zeta}{d\tau} = w(\tau)^2 .
$$

So the speed $\lvert d\zeta/d\tau \rvert = \lvert w \rvert^2$ is a polynomial, and the arc length, the unit tangent and the offset curves are exact polynomial or rational expressions. That is the Pythagorean-hodograph (PH) property.

- **Controls.** 128 complex controls $w_0 \dots w_{127}$ (`centerPreimageControls`), extended **antiperiodically**: $w_{e + 128 k} = (-1)^k\, w_e$. The sign change is required: on one lap the tangent turns by $2\pi$, so $w$, which carries half of the tangent angle, turns by $\pi$.
- **Span in Bézier form.** $b_0 = \tfrac12 (w_{e-1} + w_e)$, $b_1 = w_e$, $b_2 = \tfrac12 (w_e + w_{e+1})$, and $w(\nu) = b_0 (1-\nu)^2 + 2\, b_1\, \nu (1-\nu) + b_2\, \nu^2$.
- **Hodograph** of the span in Bernstein form of degree 4: $\zeta'_0 = b_0^2$, $\zeta'_1 = b_0 b_1$, $\zeta'_2 = \tfrac13 (b_0 b_2 + 2 b_1^2)$, $\zeta'_3 = b_1 b_2$, $\zeta'_4 = b_2^2$.
- **Position** on the span: the quintic Bézier curve with the controls $\zeta_0$ = start of the span and $\zeta_{k+1} = \zeta_k + \tfrac{1}{10}\, \zeta'_k$ (that is the span width $\tfrac12$ divided by 5).
- **Span displacement:** $\Phi_e = \zeta_5 - \zeta_0 = \tfrac12 \sum_{a=0}^{2} \sum_{c=0}^{2} \Gamma_{ac}\, b_a b_c$ (complex products, no conjugate), with the Gram matrix of the quadratic Bernstein basis, row by row: `Γ = [[1/5, 1/10, 1/30], [1/10, 2/15, 1/10], [1/30, 1/10, 1/5]]`.
- **Span starts.** Span $2k$ starts at the gate point $Z_k$; span $2k+1$ starts at $Z_k + \Phi_{2k}$. The gates follow from the first one: $Z_{k+1} = Z_k + \Phi_{2k} + \Phi_{2k+1}$ (`gatesFromPreimage`).
- **Closure:** $\sum_{e=0}^{127} \Phi_e = 0$.
- **Speed** of the span in Bernstein form of degree 4: $\sigma_0 = \lvert b_0 \rvert^2$, $\sigma_1 = \text{Re}(b_0 \bar b_1)$, $\sigma_2 = \tfrac13 \big(\text{Re}(b_0 \bar b_2) + 2 \lvert b_1 \rvert^2\big)$, $\sigma_3 = \text{Re}(b_1 \bar b_2)$, $\sigma_4 = \lvert b_2 \rvert^2$. The exact length of the span is $\tfrac{1}{10} \sum_k \sigma_k$.
- **Tangent and curvature:** the unit tangent is $w^2 / \lvert w \rvert^2$ and the curvature is $\dfrac{4\, \text{Im}(\bar w\, w_\nu)}{\lvert w \rvert^4}$, with $w_\nu = dw/d\nu = 2 \big( (1-\nu)(b_1 - b_0) + \nu (b_2 - b_1) \big)$.

### A.2 Track edges

The edge at the signed distance $d_e$ (left positive) is the exact offset $\zeta + d_e\, \mathrm i\, w^2 / \lvert w \rvert^2$. On one span it is a rational Bézier curve of degree 9 with the homogeneous controls $\zeta^{h}_k$ and the weights $\varpi_k$:

$$
\zeta^{h}_k = \sum_{i + j = k} \frac{\binom{5}{i} \binom{4}{j}}{\binom{9}{k}} \left( \zeta_i\, \sigma_j + d_e\, \mathrm i\, \zeta'_j \right), \qquad
\varpi_k = \sum_{i + j = k} \frac{\binom{5}{i} \binom{4}{j}}{\binom{9}{k}}\, \sigma_j, \qquad
i = 0 \dots 5, \quad j = 0 \dots 4 .
$$

(`exactOffsetBoundary`). A point of the edge is the Bézier value of the $\zeta^{h}_k$ divided by the Bézier value of the $\varpi_k$. The edges are used for the drawing. The solver uses the constant edge distances.

### A.3 From a guide polygon to the controls

`preimageFromGuide` in `src/model/catalog.ts`:

1. **Guide.** A closed polygon of 8 to 128 vertices, counterclockwise (a clockwise polygon is reversed). Each corner is rounded: the two sides of a vertex are cut at the distance $\min(28\ \text{m},\ 0.32 \times \text{the shorter of the two sides})$ from the vertex, and the cut is replaced by a quadratic Bézier arc with the vertex as its control point (20 points on the arc, 12 points on each straight part).
2. **128 points** $Q_e$ at equal steps of length along the rounded polygon.
3. **First controls.** With the central difference $\Delta_e = Q_{e+1} - Q_{e-1}$ and its angle $\varphi_e$, unwrapped so that it is continuous along the lap: $w_e = \sqrt{\lvert \Delta_e \rvert}\, e^{\mathrm i \varphi_e / 2}$. Then $\tfrac12 w_e^2 = \tfrac12 \Delta_e$ is about one point spacing, as a span displacement must be.
4. **Smoothing.** 4 passes of $w_e \leftarrow \tfrac14 (w_{e-1} + 2 w_e + w_{e+1})$ with the antiperiodic signs at the two ends.
5. **Closure.** Newton iteration on the two real equations $\sum_e \Phi_e = 0$ with 16 real directions: the antiperiodic modes $e^{\mathrm i (2 m + 1) \pi e / 128}$ and $\mathrm i\, e^{\mathrm i (2 m + 1) \pi e / 128}$ for $m = 0 \dots 7$ (in this expression the base $e$ is Euler's number and the exponent $e$ is the span index). The Jacobian (2 × 16) comes from finite differences with the step $10^{-5}$. The step is the minimum-norm solution of the linearised equations. At most 8 iterations, until the residual is below $10^{-12}$ m.
6. **Gates** from the controls with $Z_0 = 0$, then shifted so that the bounding box of the curve is centred on the origin.

The six lab tracks are fixed guide polygons (`PRESETS`): scaled, rotated, turned to their principal axis, made counterclockwise, and built at 1.5 times their listed size. A custom track is a guide polygon that the user edits (`compileEditableTrack`); it is centred on its bounding box and built at its listed size.

## References

1. M. Massaro and D. J. N. Limebeer, "Minimum-Lap-Time Optimisation and Simulation," *Vehicle System Dynamics*, vol. 59, no. 7, 2021. doi:10.1080/00423114.2021.1910718
2. T. Lipp and S. Boyd, "Minimum-Time Speed Optimisation over a Fixed Path," *International Journal of Control*, vol. 87, no. 6, 2014. doi:10.1080/00207179.2013.875224
3. A. Heilmeier et al., "Minimum Curvature Trajectory Planning and Control for an Autonomous Race Car," *Vehicle System Dynamics*, vol. 58, no. 10, 2020. doi:10.1080/00423114.2019.1631455
4. J. Nocedal and S. J. Wright, *Numerical Optimization*, 2nd ed., Springer, 2006 (chapter 19, interior-point methods). doi:10.1007/978-0-387-40065-5
5. R. T. Farouki, *Pythagorean-Hodograph Curves: Algebra and Geometry Inseparable*, Springer, 2008. doi:10.1007/978-3-540-73398-0
