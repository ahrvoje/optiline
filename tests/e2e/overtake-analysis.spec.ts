import { expect, test } from "@playwright/test";

test("analyzes braking zones and an overtake attempt on the Madring", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.goto("/");
  await expect(page.locator("#engine-status")).toContainText("Verified center baseline", { timeout: 30_000 });

  await page.locator(".track-card", { hasText: "Madring" }).click();
  await expect(page.locator("#track-name")).toHaveText("Madring (Madrid)");
  // The circuit brings its Formula 1 car preset; a sampled circuit has no edit action.
  await expect(page.locator("#setting-powerKw")).toHaveValue("553");
  await expect(page.locator(".track-row", { hasText: "Madring" }).locator(".track-action")).toHaveCount(0);
  await expect(page.locator("#track-attribution")).toContainText("OpenStreetMap");

  await page.locator("#tab-analysis").click();
  await expect(page.locator("#analysis-empty")).toBeVisible();
  await expect(page.locator("#analyze-corner-button")).toBeDisabled();

  // The real line of the 2026 qualifying laps is a legend entry with a checkbox, off by default.
  const realLine = page.locator('[data-legend="real"] input[type="checkbox"]');
  await expect(page.locator('[data-legend="real"]')).toContainText("Real line, 2026 qualifying");
  await expect(realLine).not.toBeChecked();
  await realLine.check();
  await expect(realLine).toBeChecked();

  await page.locator("#optimize-button").click();
  await expect(page.locator("#engine-status")).toContainText("Verified optimum", { timeout: 60_000 });
  // 2026 pole lap: 91.824 s.
  const lap = Number.parseFloat((await page.locator("#lap-time").textContent())!);
  expect(Math.abs(lap - 91.824)).toBeLessThan(0.92);

  await expect(page.locator("#analysis-summary")).toContainText(/inside-line lap \d/, { timeout: 60_000 });
  expect(await page.locator("#analysis-rows tr").count()).toBeGreaterThanOrEqual(8);

  // The overtake analysis runs by itself; the result is judged by the real 2026 race.
  await expect(page.locator("#engine-status")).toContainText("overtaking places (magenta)", { timeout: 120_000 });
  await expect(page.locator("#analysis-summary")).toContainText("2026 race: 19 on-track passes");
  // No corner of the Madring saw ten or more passes: none is a main overtaking place.
  await expect(page.locator("#analysis-rows td.verdict-good")).toHaveCount(0);

  await page.locator("#analysis-rows tr", { hasText: "T1" }).first().click();
  await expect(page.locator("#corner-select")).toHaveValue(/\d+/);
  await expect(page.locator("#analysis-detail")).toContainText("T1: occasional passes. 2026 race: 6 on-track passes here.");
  await page.locator("#analyze-corner-button").click();
  await expect(page.locator("#analysis-detail")).toContainText("Calibrated model:", { timeout: 60_000 });

  // The legend names the lines, the bands, and the markers of the selected corner.
  const legend = page.locator("#track-legend");
  for (const id of ["optimal", "secondary", "corner", "primaryBraking", "opportunityMarginal", "attacker", "markerSqueeze"]) {
    await expect(legend.locator(`[data-legend="${id}"]`)).toBeVisible();
  }
  await expect(legend).toContainText("Occasional overtaking place");

  // Looped demonstration of the maneuver at Turn 1: two cars, started and stopped from the panel.
  const demoButton = page.locator("#demo-button");
  await expect(demoButton).toBeEnabled();
  await expect(page.locator("#demo-select option")).toHaveCount(2);
  await expect(page.locator("#demo-caption")).toContainText("owns the corner");
  await demoButton.click();
  await expect(page.locator("#engine-status")).toContainText("Overtake demonstration · T1 · pass");
  await expect(demoButton).toHaveText("■ STOP LOOP");
  await page.locator("#demo-select").selectOption("short");
  await expect(page.locator("#engine-status")).toContainText("Overtake demonstration · T1 · no pass");
  await expect(page.locator("#demo-caption")).toContainText("falls in behind the leader");
  await demoButton.click();
  await expect(demoButton).toHaveText("▶ SHOW MANEUVER");
  await expect(page.locator("#engine-status")).toContainText("overtaking places (magenta)");

  // The inside line is a choice for the run; the chart then shows its profile.
  await page.locator("#focus-select").selectOption("secondary");
  await expect(page.locator("#profile-canvas")).toHaveAttribute("data-focus-trajectory", "secondary");
  await page.locator("#play-button").click();
  await expect(page.locator("#engine-status")).toHaveText("Race playback");
  await page.locator("#play-button").click();
  // The attack line of the selected corner and the real line are choices for the run too.
  await expect(page.locator('#focus-select option[value="attack"]')).toHaveText("Attack line · T1 · car alone");
  await page.locator("#focus-select").selectOption("attack");
  await expect(page.locator("#profile-canvas")).toHaveAttribute("data-focus-trajectory", "attack");
  await expect(page.locator("#analysis-summary")).toContainText(/real-line lap \d+\.\d+ s \(\+\d+\.\d+ s, model car within 1 m of the real line\)/);
  await realLine.uncheck();
  await page.locator("#focus-select").selectOption("real");
  await expect(page.locator("#profile-canvas")).toHaveAttribute("data-focus-trajectory", "real");
  // The run on the real line shows the real line.
  await expect(realLine).toBeChecked();
  await page.locator("#focus-select").selectOption("current");

  // The overlay can be hidden and shown without an error; the band entries of the legend follow it.
  await page.locator("#zones-toggle").uncheck();
  await expect(legend.locator('[data-legend="corner"]')).toHaveCount(0);
  await page.locator("#zones-toggle").check();
  await expect(legend.locator('[data-legend="corner"]')).toBeVisible();
  await page.locator("#tab-configuration").click();
  await expect(page.locator("#settings-grid")).toBeVisible();
  expect(pageErrors).toEqual([]);
});
