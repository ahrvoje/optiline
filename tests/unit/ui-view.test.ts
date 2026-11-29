import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { fitLayout, layoutBox, MIN_HEIGHT, MIN_WIDTH } from "@/ui-view";

const SOURCE_ROOT = fileURLToPath(new URL("../../src", import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

describe("UI view", () => {
  it("leaves a window of the design size or larger unscaled", () => {
    expect(fitLayout(MIN_WIDTH, MIN_HEIGHT)).toEqual({ scale: 1, width: MIN_WIDTH, height: MIN_HEIGHT });
    expect(fitLayout(1440, 900)).toEqual({ scale: 1, width: 1440, height: 900 });
  });

  it("scales the design size down until a smaller window shows the whole page", () => {
    for (const [viewWidth, viewHeight] of [[844, 390], [390, 844], [1000, 900], [1300, 500]] as const) {
      const layout = fitLayout(viewWidth, viewHeight);
      expect(layout.scale).toBeLessThan(1);
      // The layout is not smaller than the design size, and the scaled page fills the window exactly.
      expect(layout.width).toBeGreaterThanOrEqual(MIN_WIDTH - 1e-9);
      expect(layout.height).toBeGreaterThanOrEqual(MIN_HEIGHT - 1e-9);
      expect(layout.width * layout.scale).toBeCloseTo(viewWidth, 9);
      expect(layout.height * layout.scale).toBeCloseTo(viewHeight, 9);
    }
  });

  it("gives the box of an element of an unscaled page unchanged", () => {
    const element = { getBoundingClientRect: () => ({ left: 12, top: 34, width: 640.5, height: 480.25 }) as DOMRect };
    expect(layoutBox(element)).toEqual({ left: 12, top: 34, width: 640.5, height: 480.25, scale: 1 });
  });

  it("is the only module that reads a screen box or the device pixel ratio", () => {
    const offenders = sourceFiles(SOURCE_ROOT)
      .filter(path => !path.endsWith("ui-view.ts"))
      .filter(path => /getBoundingClientRect|devicePixelRatio|offset(Width|Height)|client(Width|Height)/.test(readFileSync(path, "utf8")));
    expect(offenders).toEqual([]);
  });
});
