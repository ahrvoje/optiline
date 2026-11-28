import { describe, expect, it } from "vitest";
import { LINE_COLORS } from "@/model/contracts";
import { buildDisplayList, legendEntries, LINE_STYLES, strokesOf, ZONE_COLORS } from "@/renderer/display-list";
import { TessellationCache, type CurvatureLineSpec } from "@/renderer/ph-tessellate";
import { emptyScene } from "@/renderer/scene";

describe("optimizer intermediate rendering", () => {
  it("draws the intermediate discovery line as provisional", () => {
    const scene = emptyScene();
    scene.showCenterline = false;
    scene.provisionalBest = {
      kind: "curvature",
      pathLengthM: 8,
      samples: Float64Array.from({ length: 40 }, (_, index) => {
        const sample = Math.floor(index / 5);
        const field = index % 5;
        const angle = 2 * Math.PI * sample / 8;
        return [Math.cos(angle), Math.sin(angle), -Math.sin(angle), Math.cos(angle), 1][field]!;
      }),
    };
    const primitive = buildDisplayList(scene, 800, 600, new TessellationCache()).find(
      item => item.kind === "line" && item.color === LINE_COLORS.provisionalBest,
    );
    expect(primitive).toMatchObject({
      kind: "line",
      color: LINE_COLORS.provisionalBest,
      widthPx: 2,
      dash: [8, 6],
    });
    expect(primitive?.kind === "line" ? primitive.pts.length : 0).toBe(18);
  });
});

describe("analysis overlay", () => {
  it("draws overtake chances in magenta above the corner bands and below the braking strips", () => {
    const scene = emptyScene();
    const band = { pts: Float32Array.from([0, 0, 50, 0]), widthM: 12 };
    scene.camera = { centerX: 0, centerY: 0, scale: 2 };
    scene.zones = {
      corners: [band],
      opportunities: [{ band, clear: true }, { band, clear: false }],
      primaryBraking: [{ pts: band.pts, widthM: 3.4 }],
      secondaryBraking: [],
      markers: [],
      labels: [],
    };
    const colors = buildDisplayList(scene, 800, 600, new TessellationCache())
      .filter(item => item.kind === "line" && item.flat === true)
      .map(item => item.color);
    expect(colors).toEqual([
      ZONE_COLORS.corner, ZONE_COLORS.opportunityClear, ZONE_COLORS.opportunityMarginal, ZONE_COLORS.primaryBraking,
    ]);
    const chance = buildDisplayList(scene, 800, 600, new TessellationCache())
      .find(item => item.color === ZONE_COLORS.opportunityClear);
    // Full track width in screen pixels: 12 m at 2 px per metre.
    expect(chance?.kind === "line" ? chance.widthPx : 0).toBe(24);
  });
});

describe("real line", () => {
  it("draws each dot with a white and a black ring of 1 px, only while it is switched on", () => {
    const scene = emptyScene();
    scene.realLine = { pts: Float32Array.from([0, 0, 50, 0, 50, 50]), visible: false };
    const strokes = () => buildDisplayList(scene, 800, 600, new TessellationCache())
      .filter(item => item.kind === "line" && item.pts === scene.realLine!.pts);
    expect(strokes()).toEqual([]);
    scene.realLine.visible = true;
    const dash = LINE_STYLES.real.dash, width = LINE_STYLES.real.widthPx;
    expect(strokes().map(item => ({ ...item, pts: null }))).toEqual([
      { kind: "line", pts: null, color: "#ffffff", widthPx: width + 4, dash },
      { kind: "line", pts: null, color: "#000000", widthPx: width + 2, dash },
      { kind: "line", pts: null, color: LINE_STYLES.real.color, widthPx: width, dash },
    ]);
    // Round ends make a dot as long as the stroke is wide, plus the dash: the white rings of two dots do not touch.
    expect(dash[0] + dash[1]).toBeGreaterThan(dash[0] + width + 4 + 2);
    expect(strokesOf(LINE_STYLES.optimal)).toEqual([{ color: LINE_STYLES.optimal.color, widthPx: LINE_STYLES.optimal.widthPx, dash: null }]);
  });
});

describe("legend", () => {
  const line = (): CurvatureLineSpec => ({
    kind: "curvature",
    pathLengthM: 8,
    samples: Float64Array.from({ length: 40 }, (_, index) => {
      const angle = 2 * Math.PI * Math.floor(index / 5) / 8;
      return [Math.cos(angle), Math.sin(angle), -Math.sin(angle), Math.cos(angle), 1][index % 5]!;
    }),
  });

  it("is empty for an empty scene", () => {
    expect(legendEntries(emptyScene())).toEqual([]);
  });

  it("lists every line and band of the scene with the stroke that the display list draws", () => {
    const scene = emptyScene();
    const band = { pts: Float32Array.from([0, 0, 50, 0]), widthM: 12 };
    scene.certifiedBest = line();
    scene.secondaryLine = line();
    scene.attackerLine = line();
    scene.zones = {
      corners: [band],
      opportunities: [],
      primaryBraking: [band],
      secondaryBraking: [band],
      markers: [{ pts: [0, 0, 1, 1], color: ZONE_COLORS.markerSqueeze }],
      labels: [],
    };
    const entries = legendEntries(scene);
    expect(entries.map(entry => entry.id)).toEqual([
      "optimal", "secondary", "corner", "primaryBraking", "secondaryBraking", "opportunityClear",
      "opportunityMarginal", "attacker", "markerSqueeze",
    ]);
    const primitives = buildDisplayList(scene, 800, 600, new TessellationCache());
    for (const entry of entries) {
      const drawn = primitives.filter(item => item.kind === "line" && item.color === entry.style.color);
      // No overtaking place is in this scene, but the legend still explains the two magenta bands.
      if (entry.id.startsWith("opportunity")) { expect(drawn).toEqual([]); continue; }
      expect(drawn.length, entry.id).toBeGreaterThan(0);
      if (entry.kind === "line") {
        expect(drawn[0], entry.id).toMatchObject({ widthPx: entry.style.widthPx, dash: entry.style.dash });
      }
    }
    // The optimal line is wider than every line that can lie on it.
    for (const style of [LINE_STYLES.secondary, LINE_STYLES.attacker, LINE_STYLES.real, LINE_STYLES.saved, LINE_STYLES.progress]) {
      expect(LINE_STYLES.optimal.widthPx).toBeGreaterThan(style.widthPx + 1);
    }
    // Without the inside-line braking strips and without markers, their entries are gone.
    scene.zones.secondaryBraking = [];
    scene.zones.markers = [];
    const ids = legendEntries(scene).map(entry => entry.id);
    expect(ids).not.toContain("secondaryBraking");
    expect(ids).not.toContain("markerSqueeze");
  });
});
