import { expect, test, type Page } from "@playwright/test";

// The viewport changes during the test; touches go through the input pipeline of the browser.
test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

const SIZES = [
  { name: "phone, landscape", width: 844, height: 390 },
  { name: "phone, portrait", width: 390, height: 844 },
  { name: "tablet, landscape", width: 1024, height: 768 },
  { name: "desktop, narrow", width: 1080, height: 778 },
  { name: "desktop, low", width: 1280, height: 720 },
  { name: "desktop", width: 1440, height: 900 },
] as const;

interface Finding { kind: string; element: string; by: string; px: number; text: string; }

/**
 * Content that the user cannot bring into view. Runs in the page.
 *
 * - "hidden": a box hides a part of its own content (no scroll in that direction).
 * - "cut": a text or a control is outside a box that hides its overflow.
 * - "outside": a text or a control is outside the window.
 * - "overlap": two overlays of the track view cover one another.
 *
 * Content inside a box that scrolls is not a finding: the user can scroll to it.
 */
function findCutContent(): Finding[] {
  const findings: Finding[] = [];
  const app = document.querySelector<HTMLElement>("#app")!;
  // Screen pixels per layout pixel: the UI view scales the page in a small window.
  const scale = app.getBoundingClientRect().width / app.offsetWidth, tolerance = 1.5 * scale;
  const describe = (element: Element): string =>
    `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}${typeof element.className === "string" && element.className ? `.${element.className.trim().split(/\s+/).join(".")}` : ""}`;
  const add = (kind: string, element: Element, by: Element | null, px: number): void => {
    findings.push({ kind, element: describe(element), by: by ? describe(by) : "", px: Math.round(px), text: (element.textContent ?? "").trim().slice(0, 40) });
  };
  for (const element of document.querySelectorAll("body *")) {
    // The toast is a short message on top of the page. Parts of a drawing are judged by their <svg>.
    if (element.closest("#toast") || (element.closest("svg") && element.tagName !== "svg")) continue;
    if (element.getClientRects().length === 0) continue;
    const style = getComputedStyle(element);
    if (style.visibility === "hidden") continue;
    // The status line shows three dots at its end if a long status does not fit.
    if (element.id !== "engine-status") {
      if (/hidden|clip/.test(style.overflowX) && element.scrollWidth - element.clientWidth > 1) add("hidden", element, null, element.scrollWidth - element.clientWidth);
      if (/hidden|clip/.test(style.overflowY) && element.scrollHeight - element.clientHeight > 1) add("hidden", element, null, element.scrollHeight - element.clientHeight);
    }
    const hasText = [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent!.trim() !== "");
    const isControl = /^(button|select|input|canvas|svg)$/i.test(element.tagName);
    if (!hasText && !isControl) continue;
    let rect = element.getBoundingClientRect();
    if (hasText && !isControl) { const range = document.createRange(); range.selectNodeContents(element); rect = range.getBoundingClientRect(); }
    if (rect.width === 0 || rect.height === 0) continue;
    const box = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
    for (let ancestor = element.parentElement; ancestor && ancestor !== document.documentElement; ancestor = ancestor.parentElement) {
      const ancestorStyle = getComputedStyle(ancestor), clip = ancestor.getBoundingClientRect();
      const cutX = Math.max(clip.left - box.left, box.right - clip.right), cutY = Math.max(clip.top - box.top, box.bottom - clip.bottom);
      if (ancestorStyle.overflowX !== "visible" && cutX > tolerance) {
        if (!/auto|scroll/.test(ancestorStyle.overflowX)) add("cut", element, ancestor, cutX / scale);
        // Seen from farther out, the content ends at this box.
        box.left = Math.max(box.left, clip.left); box.right = Math.min(box.right, clip.right);
      }
      if (ancestorStyle.overflowY !== "visible" && cutY > tolerance) {
        if (!/auto|scroll/.test(ancestorStyle.overflowY)) add("cut", element, ancestor, cutY / scale);
        box.top = Math.max(box.top, clip.top); box.bottom = Math.min(box.bottom, clip.bottom);
      }
    }
    const view = document.documentElement;
    const outside = Math.max(-box.left, box.right - view.clientWidth, -box.top, box.bottom - view.clientHeight);
    if (box.right > box.left && box.bottom > box.top && outside > tolerance) add("outside", element, null, outside / scale);
  }
  const overlays = [...document.querySelectorAll(".viewer-overlays > *")].filter(element => element.getClientRects().length > 0);
  for (const [index, first] of overlays.entries()) {
    for (const second of overlays.slice(index + 1)) {
      const a = first.getBoundingClientRect(), b = second.getBoundingClientRect();
      const width = Math.min(a.right, b.right) - Math.max(a.left, b.left), height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (width > tolerance && height > tolerance) add("overlap", first, second, Math.min(width, height) / scale);
    }
  }
  return findings;
}

/** The audit at each window size. `prepare` puts the page into the state to check after each resize. */
async function expectAllContentInReach(page: Page, state: string, prepare?: () => Promise<void>): Promise<void> {
  for (const size of SIZES) {
    await page.setViewportSize({ width: size.width, height: size.height });
    await prepare?.();
    // One frame, so the layout of the new size is in place.
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect(await page.evaluate(findCutContent), `${state}, ${size.name} ${size.width} x ${size.height}`).toEqual([]);
  }
}

test("no content is cut off without a scroll, on a phone and on a desktop", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.goto("/");
  await expect(page.locator("#engine-status")).toContainText("Verified center baseline", { timeout: 30_000 });

  // The circuit with the longest name, and with real pass counts of two digits.
  await page.locator(".track-card", { hasText: "Interlagos" }).click();
  await expect(page.locator("#track-name")).toHaveText("Autódromo José Carlos Pace (Interlagos)");
  await expectAllContentInReach(page, "configuration");

  await page.locator("#optimize-button").click();
  await expect(page.locator("#engine-status")).toContainText("overtaking places (magenta)", { timeout: 120_000 });
  await page.locator("#tab-analysis").click();
  await page.locator("#analysis-rows tr").first().click();
  await page.locator("#analyze-corner-button").click();
  await expect(page.locator("#analysis-detail")).toContainText("Calibrated model:", { timeout: 60_000 });
  // The longest choice of the RUN LINE list, and the full legend with the entries of the selected corner.
  await page.locator("#focus-select").selectOption("attack");
  await expect(page.locator('#track-legend [data-legend="markerSqueeze"]')).toBeVisible();
  await expectAllContentInReach(page, "overtake analysis");

  // The layout follows the layout width of the page, not the width of the window:
  // a phone in landscape has a wide layout, so the corner table fits without a scroll.
  await page.setViewportSize({ width: 844, height: 390 });
  const landscape = await page.locator("#analysis-panel").evaluate(panel => ({
    layoutWidth: document.querySelector<HTMLElement>("#app")!.offsetWidth,
    fits: panel.scrollWidth <= panel.clientWidth,
  }));
  expect(landscape.layoutWidth).toBeGreaterThan(1150);
  expect(landscape.fits).toBe(true);

  // A phone in portrait has the narrow layout: one finger slides the corner table sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = page.locator("#analysis-panel"), firstRow = page.locator("#analysis-rows tr").first();
  await firstRow.scrollIntoViewIfNeeded();
  /** Screen box of a cell of the first row, relative to the panel box. */
  const cellInPanel = (cell: "first" | "last"): Promise<{ left: number; right: number; width: number }> =>
    firstRow.evaluate((row, which) => {
      const box = (which === "first" ? row.firstElementChild! : row.lastElementChild!).getBoundingClientRect();
      const frame = document.querySelector("#analysis-panel")!.getBoundingClientRect();
      return { left: box.left - frame.left, right: frame.right - box.right, width: box.width };
    }, cell);
  expect(await panel.evaluate(element => element.scrollLeft)).toBe(0);
  // The count of real passes is the last column: it is outside the panel before the slide.
  expect((await cellInPanel("last")).right).toBeLessThan(0);
  await expect(firstRow.locator("td").last()).toHaveText("17");

  const rowBox = (await firstRow.boundingBox())!, panelBox = (await panel.boundingBox())!;
  const start = { x: panelBox.x + panelBox.width * 0.8, y: rowBox.y + rowBox.height / 2 };
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", x?: number): Promise<unknown> =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: x === undefined ? [] : [{ x, y: start.y, id: 0 }] });
  await touch("touchStart", start.x);
  for (let step = 1; step <= 10; step++) {
    await touch("touchMove", start.x - 12 * step);
    await page.waitForTimeout(16);
  }
  await touch("touchEnd");
  await expect.poll(() => panel.evaluate(element => element.scrollLeft)).toBeGreaterThan(100);
  await expect.poll(async () => (await cellInPanel("last")).right).toBeGreaterThanOrEqual(-0.5);
  // The corner name of the row stays in view beside its count.
  const label = await cellInPanel("first");
  expect(label.left).toBeGreaterThanOrEqual(-0.5);
  expect(label.width).toBeGreaterThan(5);
  // The slide was no tap: the configuration of the page is unchanged.
  await page.waitForTimeout(400);
  await expect(page.locator("#corner-select")).toHaveValue(await firstRow.getAttribute("data-corner") ?? "");
  await panel.evaluate(element => { element.scrollLeft = 0; });

  // The bar of the track editor is a part of the title block: it covers no other overlay.
  await page.locator("#tab-configuration").click();
  await page.locator("#new-track-button").click();
  await expect(page.locator("#track-editor")).toBeVisible();
  await expectAllContentInReach(page, "track editor");
  expect(pageErrors).toEqual([]);
});
