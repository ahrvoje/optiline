/**
 * Scene -> ordered primitive list (§15.1).
 *
 * Both renderers replay this one list in order, which makes the
 * mandated draw order a structural property: the WebGPU path and the
 * Canvas 2D fallback cannot disagree on ordering because neither owns
 * it.
 */
import { LINE_COLORS } from "@/model/contracts";
import type { CameraState } from "@/renderer/camera";
import { TessellationCache } from "@/renderer/ph-tessellate";
import type { RenderScene } from "@/renderer/scene";
import { denormalizeCandidates } from "@/renderer/scene";
import { frontMarkerTriangle, rectangleCorners, rectangleTriangles } from "@/renderer/vehicle-draw";

export const BACKGROUND_COLOR = "#14171b";
export const GRID_COLOR = "#1c2128";
export const LANE_COLOR = "#242a31";
export const STRIPE_LIGHT = "#e8eaed";
export const STRIPE_DARK = "#14171b";

export type Primitive =
  | { kind: "fill"; tris: ArrayLike<number>; color: string }
  | {
      kind: "line";
      pts: ArrayLike<number>;
      color: string;
      widthPx: number;
      /** [dashPx, gapPx] or null for solid. */
      dash: [number, number] | null;
      /** Flat stroke ends; the default is round. */
      flat?: boolean;
    };

export const ZONE_COLORS = {
  corner: "rgba(64,150,255,0.34)",
  primaryBraking: "rgba(255,40,40,0.50)",
  secondaryBraking: "rgba(255,165,0,0.50)",
  secondaryLine: "#ffe082",
  opportunityClear: "rgba(255,0,255,0.50)",
  opportunityMarginal: "rgba(255,0,255,0.26)",
  attackerLine: "#40e0d0",
  markerApproach: "#8a94a0",
  markerZoneStart: "#7ee000",
  markerSqueeze: "#ffffff",
} as const;

export interface LineStyle {
  color: string;
  widthPx: number;
  dash: [number, number] | null;
  /** Outline rings around the stroke, from the stroke outward. A ring follows the dashes of the line. */
  rings?: readonly { color: string; widthPx: number }[];
}

/** The strokes of a line style in drawing order: its rings from the outside in, then the line itself. */
export function strokesOf(style: LineStyle): { color: string; widthPx: number; dash: [number, number] | null }[] {
  const rings = style.rings ?? [], strokes = [{ color: style.color, widthPx: style.widthPx, dash: style.dash }];
  for (const ring of rings) strokes.unshift({ color: ring.color, widthPx: strokes[0]!.widthPx + 2 * ring.widthPx, dash: style.dash });
  return strokes;
}

/** Stroke of every line kind. The display list and the legend both read this table. */
export const LINE_STYLES = {
  centerline: { color: LINE_COLORS.centerlineIdle, widthPx: 1.5, dash: null },
  // The widest line: it is drawn below the other lines and stays visible where one of them lies on it.
  optimal: { color: LINE_COLORS.certifiedBest, widthPx: 5, dash: null },
  progress: { color: LINE_COLORS.provisionalBest, widthPx: 2, dash: [8, 6] },
  secondary: { color: ZONE_COLORS.secondaryLine, widthPx: 2, dash: [7, 4] },
  attacker: { color: ZONE_COLORS.attackerLine, widthPx: 2.5, dash: null },
  // Round stroke ends turn a dash of 1 px into a dot. A black and a white ring of 1 px around each
  // dot keep it visible on every line and band; the gap leaves room for the rings.
  real: { color: "#ff3b30", widthPx: 2.5, dash: [1, 10], rings: [{ color: "#000000", widthPx: 1 }, { color: "#ffffff", widthPx: 1 }] },
  /** A saved line and a marker take their color from the scene. */
  saved: { color: "", widthPx: 2, dash: [6, 5] },
  marker: { color: "", widthPx: 2, dash: [5, 4] },
} satisfies Record<string, LineStyle>;

export interface LegendEntry {
  id: string;
  group: "Lines" | "Bands" | "Selected corner";
  label: string;
  /** A band is a translucent strip on the track surface; a line is a stroke. */
  kind: "line" | "band";
  style: LineStyle;
  /** Set for an entry that the user can switch on and off: its present state. */
  checked?: boolean;
}

/** Legend of the scene: one entry for each kind of line and band that the display list draws now. */
export function legendEntries(scene: RenderScene): LegendEntry[] {
  const entries: LegendEntry[] = [];
  const line = (id: string, group: LegendEntry["group"], label: string, style: LineStyle): void => {
    entries.push({ id, group, label, kind: "line", style });
  };
  const band = (id: string, label: string, color: string): void => {
    entries.push({ id, group: "Bands", label, kind: "band", style: { color, widthPx: 0, dash: null } });
  };
  if (scene.track && scene.showCenterline) line("centerline", "Lines", "Track center line", LINE_STYLES.centerline);
  if (scene.certifiedBest) line("optimal", "Lines", "Optimal line (primary)", LINE_STYLES.optimal);
  if (scene.provisionalBest) line("progress", "Lines", "Solver progress", LINE_STYLES.progress);
  if (scene.realLine) entries.push({ id: "real", group: "Lines", label: "Real line, 2026 qualifying", kind: "line", style: LINE_STYLES.real, checked: scene.realLine.visible });
  if (scene.secondaryLine) line("secondary", "Lines", "Inside line (secondary)", LINE_STYLES.secondary);
  const saved = scene.savedLines[0];
  if (saved) line("saved", "Lines", "Saved line", { ...LINE_STYLES.saved, color: saved.color });
  const zones = scene.zones;
  if (zones) {
    band("corner", "Corner", ZONE_COLORS.corner);
    band("primaryBraking", "Braking, optimal line", ZONE_COLORS.primaryBraking);
    if (zones.secondaryBraking.length > 0) band("secondaryBraking", "Braking, inside line", ZONE_COLORS.secondaryBraking);
    band("opportunityClear", "Main overtaking place", ZONE_COLORS.opportunityClear);
    band("opportunityMarginal", "Occasional overtaking place", ZONE_COLORS.opportunityMarginal);
  }
  if (scene.attackerLine) line("attacker", "Selected corner", "Attack line", LINE_STYLES.attacker);
  if (zones) {
    const marker = (id: string, label: string, color: string): void => {
      if (zones.markers.some(item => item.color === color)) line(id, "Selected corner", label, { ...LINE_STYLES.marker, color });
    };
    marker("markerApproach", "Start of the approach", ZONE_COLORS.markerApproach);
    marker("markerZoneStart", "Start of the side-by-side zone", ZONE_COLORS.markerZoneStart);
    marker("markerSqueeze", "Squeeze point: room for two cars ends", ZONE_COLORS.markerSqueeze);
  }
  return entries;
}

const TESSELLATION_TOL_CSS_PX = 0.35; // §15.1

export function buildDisplayList(
  scene: RenderScene,
  viewportW: number,
  viewportH: number,
  cache: TessellationCache,
): Primitive[] {
  const prims: Primitive[] = [];
  const scale = scene.camera.scale;
  const tolWorld = TESSELLATION_TOL_CSS_PX / Math.max(scale, 1e-9);

  // 1. grid (background clear is the renderer's pass/fill).
  pushGrid(prims, scene.camera, viewportW, viewportH);

  if (scene.track) {
    const geom = cache.track(scene.track, tolWorld);
    // 2. lane fill.
    prims.push({ kind: "fill", tris: geom.laneTris, color: LANE_COLOR });
    // 3. start/finish stripe (light base with dark dashes -> checker cue).
    const stripe = geom.startStripe;
    const stripePts = [stripe[0], stripe[1], stripe[2], stripe[3]];
    prims.push({ kind: "line", pts: stripePts, color: STRIPE_LIGHT, widthPx: 6, dash: null });
    prims.push({ kind: "line", pts: stripePts, color: STRIPE_DARK, widthPx: 6, dash: [4, 4] });
    // 4. Closed exact-offset boundaries stay above the checker stripe,
    // so its dark squares cannot look like gaps at the periodic seam.
    prims.push({ kind: "line", pts: geom.left, color: LINE_COLORS.leftBoundary, widthPx: 2, dash: null });
    prims.push({ kind: "line", pts: geom.right, color: LINE_COLORS.rightBoundary, widthPx: 2, dash: null });
    // Idle centerline when no result exists (§15.3).
    if (scene.showCenterline) {
      prims.push({ kind: "line", pts: geom.centerline, ...LINE_STYLES.centerline });
    }
  }

  // Analysis bands sit on the lane, below every line. A band keeps a minimum
  // screen width so it stays visible when the whole circuit is in view.
  if (scene.zones) {
    const bands: [typeof scene.zones.corners, string, number][] = [
      [scene.zones.primaryBraking, ZONE_COLORS.primaryBraking, 5],
      [scene.zones.secondaryBraking, ZONE_COLORS.secondaryBraking, 5],
    ];
    // Corner bands first, then overtake chances, then the braking strips on top.
    for (const band of scene.zones.corners) {
      prims.push({
        kind: "line", pts: band.pts, color: ZONE_COLORS.corner, widthPx: Math.max(9, band.widthM * scale),
        dash: null, flat: true,
      });
    }
    for (const { band, clear } of scene.zones.opportunities) {
      prims.push({
        kind: "line", pts: band.pts, color: clear ? ZONE_COLORS.opportunityClear : ZONE_COLORS.opportunityMarginal,
        // Wider than a corner band, so a chance stands out when the whole circuit is in view.
        widthPx: Math.max(16, band.widthM * scale), dash: null, flat: true,
      });
    }
    for (const [list, color, minimumPx] of bands) {
      for (const band of list) {
        prims.push({
          kind: "line", pts: band.pts, color, widthPx: Math.max(minimumPx, band.widthM * scale),
          dash: null, flat: true,
        });
      }
    }
    for (const marker of scene.zones.markers) {
      prims.push({ kind: "line", pts: marker.pts, ...LINE_STYLES.marker, color: marker.color });
    }
  }

  // 5. translucent in-progress candidates, at most 64.
  if (scene.candidateLines && scene.candidateOffsets && scene.track) {
    const lines = denormalizeCandidates(scene.candidateLines, scene.track);
    const offsets = scene.candidateOffsets;
    const lineCount = Math.min(offsets.length, 64);
    for (let k = 0; k < lineCount; k++) {
      const start = offsets[k]!;
      const end = k + 1 < offsets.length ? offsets[k + 1]! : lines.length;
      if (end - start >= 4) {
        prims.push({
          kind: "line",
          pts: lines.subarray(start, end),
          color: LINE_COLORS.activeCandidates,
          widthPx: 1.5,
          dash: null,
        });
      }
    }
  }

  // 6. certified best: solid high-contrast.
  if (scene.certifiedBest) {
    prims.push({ kind: "line", pts: cache.line(scene.certifiedBest, tolWorld), ...LINE_STYLES.optimal });
  }

  // 7a. provisional best: dashed (flashes invalid on failed certification).
  if (scene.provisionalBest) {
    prims.push({
      kind: "line", pts: cache.line(scene.provisionalBest, tolWorld), ...LINE_STYLES.progress,
      ...(scene.invalidFlash ? { color: LINE_COLORS.invalidFlash } : {}),
    });
  }

  if (scene.realLine?.visible) {
    for (const stroke of strokesOf(LINE_STYLES.real)) prims.push({ kind: "line", pts: scene.realLine.pts, ...stroke });
  }
  if (scene.secondaryLine) {
    prims.push({ kind: "line", pts: cache.line(scene.secondaryLine, tolWorld), ...LINE_STYLES.secondary });
  }
  if (scene.attackerLine) {
    prims.push({ kind: "line", pts: cache.line(scene.attackerLine, tolWorld), ...LINE_STYLES.attacker });
  }

  // 7b. selected saved lines: dashed in profile colors.
  for (const saved of scene.savedLines) {
    prims.push({ kind: "line", pts: cache.line(saved.spec, tolWorld), ...LINE_STYLES.saved, color: saved.color });
  }

  // 8. vehicles.
  for (const v of scene.vehicles) {
    const pose = { x: v.x, y: v.y, tx: v.tx, ty: v.ty };
    if (v.envelope) {
      const c = rectangleCorners(pose, v.envelope.lengthM, v.envelope.widthM);
      prims.push({
        kind: "line",
        pts: [c[0]!, c[1]!, c[2]!, c[3]!, c[4]!, c[5]!, c[6]!, c[7]!, c[0]!, c[1]!],
        color: withAlpha(v.color, 0.72),
        widthPx: 1,
        dash: [3, 3],
      });
    }
    prims.push({
      kind: "fill",
      tris: rectangleTriangles(pose, v.lengthM, v.widthM),
      color: "#0c1015",
    });
    const body = rectangleCorners(pose, v.lengthM, v.widthM);
    prims.push({
      kind: "line",
      pts: [body[0]!, body[1]!, body[2]!, body[3]!, body[4]!, body[5]!, body[6]!, body[7]!, body[0]!, body[1]!],
      color: v.color,
      widthPx: v.focused ? 3 : 2,
      dash: null,
    });
    prims.push({
      kind: "fill",
      tris: frontMarkerTriangle(pose, v.lengthM, v.widthM),
      color: v.focused ? "#ffffff" : v.color,
    });
  }

  // 9. labels are text: rendered by the overlay canvas in both backends.
  return prims;
}

function pushGrid(
  prims: Primitive[],
  camera: CameraState,
  viewportW: number,
  viewportH: number,
): void {
  const scale = Math.max(camera.scale, 1e-9);
  const halfW = viewportW / (2 * scale);
  const halfH = viewportH / (2 * scale);
  const steps = [5, 10, 25, 50, 100, 250, 500];
  let step = steps[steps.length - 1]!;
  for (const s of steps) {
    if (s * scale >= 48) {
      step = s;
      break;
    }
  }
  const minX = camera.centerX - halfW;
  const maxX = camera.centerX + halfW;
  const minY = camera.centerY - halfH;
  const maxY = camera.centerY + halfH;
  const maxLines = 200;
  let count = 0;
  for (let x = Math.ceil(minX / step) * step; x <= maxX && count < maxLines; x += step, count++) {
    prims.push({ kind: "line", pts: [x, minY, x, maxY], color: GRID_COLOR, widthPx: 1, dash: null });
  }
  for (let y = Math.ceil(minY / step) * step; y <= maxY && count < maxLines; y += step, count++) {
    prims.push({ kind: "line", pts: [minX, y, maxX, y], color: GRID_COLOR, widthPx: 1, dash: null });
  }
}

function withAlpha(hexColor: string, alpha: number): string {
  if (hexColor.startsWith("#") && hexColor.length === 7) {
    const a = Math.round(alpha * 255)
      .toString(16)
      .padStart(2, "0");
    return `${hexColor}${a}`;
  }
  return hexColor;
}
