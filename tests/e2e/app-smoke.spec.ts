import { expect, test } from "@playwright/test";

test("loads the catalog, optimizes, saves, and resets", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.goto("/");

  // Six lab tracks and the 25 circuits of the 2026 calendar.
  await expect(page.locator(".track-card")).toHaveCount(31);
  await expect(page.locator("#track-name")).toHaveText("Azure Switchback");
  await expect(page.locator("#engine-status")).toContainText("Verified center baseline", {
    timeout: 30_000,
  });

  const play = page.locator("#play-button");
  const save = page.locator("#save-button");
  const optimize = page.locator("#optimize-button");
  await expect(play).toBeEnabled();
  await expect(save).toBeDisabled();
  await expect(optimize).toBeEnabled();
  await expect(optimize).toHaveText("OPTIMIZE");
  await expect(page.locator("#settings-grid .setting")).toHaveCount(13);
  await expect(page.locator("#setting-vMaxMps")).toHaveValue("351");
  await expect(page.locator("#setting-powerKw")).toHaveValue("553");
  await expect(page.locator("#setting-safetyMarginM")).toHaveCount(0);
  await expect(page.locator(".chart-axis-label")).toHaveCount(5);

  // A setting change checks the center line again.
  await page.locator("#setting-vMaxMps").hover();
  await page.mouse.wheel(0, -100);
  await expect(page.locator("#setting-vMaxMps")).toHaveValue("352");
  await page.locator("#setting-vMaxMps").fill("330");
  await page.locator("#setting-vMaxMps").press("Tab");
  await expect(page.locator("#engine-status")).toContainText("Verified center baseline", { timeout: 30_000 });
  const baselineLap = Number.parseFloat((await page.locator("#lap-time").textContent())!);

  await play.click();
  await expect(play).toContainText("PAUSE");
  await play.click();

  await optimize.click();
  await expect(page.locator("#engine-status")).toContainText("Verified optimum", { timeout: 30_000 });
  await expect(optimize).toHaveText("OPTIMIZE");
  const optimalLap = Number.parseFloat((await page.locator("#lap-time").textContent())!);
  expect(optimalLap).toBeLessThan(0.95 * baselineLap);
  await expect(page.locator("#station-rate")).toHaveText(/^\d+$/);
  await expect(page.locator("#optimization-time")).toHaveText(/s$/);

  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.locator("#saved-count")).toHaveText("1");
  await expect(page.locator("#saved-list .saved-item")).toHaveCount(1);
  // The saved profiles are the last choices of the list, after the lines of the analysis.
  const savedFocus = await page.locator('#focus-select option:not([value="current"])').last().getAttribute("value");
  expect(savedFocus).not.toBeNull();
  await page.locator("#focus-select").selectOption(savedFocus!);
  await expect(page.locator("#profile-canvas")).toHaveAttribute("data-focus-trajectory", savedFocus!);
  // A saved profile survives a reload.
  await page.reload();
  await expect(page.locator("#saved-count")).toHaveText("1");
  await page.locator("#saved-list .delete-profile").click();
  await expect(page.locator("#saved-count")).toHaveText("0");

  // Silver Delta: the former population search reached a certified 26.493 s in 263 s.
  await page.locator(".track-card", { hasText: "Silver Delta" }).click();
  await expect(page.locator("#engine-status")).toContainText("Verified center baseline", { timeout: 30_000 });
  await optimize.click();
  await expect(page.locator("#engine-status")).toContainText("Verified optimum", { timeout: 30_000 });
  expect(Number.parseFloat((await page.locator("#lap-time").textContent())!)).toBeLessThan(25.0);
  expect(Number.parseFloat((await page.locator("#optimization-time").textContent())!)).toBeLessThan(10);

  await page.locator("#reset-button").click();
  await expect(page.locator("#engine-status")).toContainText("Verified center baseline", { timeout: 30_000 });
  await expect(save).toBeDisabled();
  expect(pageErrors).toEqual([]);
});
