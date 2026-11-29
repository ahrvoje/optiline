import { expect, test, type CDPSession, type Locator, type Page } from "@playwright/test";

// A phone in landscape. The page design needs 1024 x 700, so the page is scaled to 390 / 700.
const VIEW = { width: 844, height: 390 };
test.use({ viewport: VIEW, hasTouch: true, isMobile: true });

interface Point { x: number; y: number; }

/** Touches go through the input pipeline of the browser, so its own scroll and tap handling take part. */
class Fingers {
  readonly #cdp: CDPSession;
  readonly #page: Page;
  constructor(cdp: CDPSession, page: Page) { this.#cdp = cdp; this.#page = page; }

  async send(type: "touchStart" | "touchMove" | "touchEnd", points: Point[]): Promise<void> {
    await this.#cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: points.map((point, id) => ({ x: point.x, y: point.y, id })),
    });
  }
  async tap(point: Point): Promise<void> {
    await this.send("touchStart", [point]);
    await this.send("touchEnd", []);
  }
  async doubleTap(point: Point): Promise<void> {
    await this.tap(point);
    await this.#page.waitForTimeout(80);
    await this.tap(point);
  }
  /** Move all fingers in a straight line from their start to their end points. */
  async move(from: Point[], to: Point[]): Promise<void> {
    const steps = 10;
    await this.send("touchStart", from);
    for (let step = 1; step <= steps; step++) {
      await this.send("touchMove", from.map((point, index) => ({
        x: point.x + (to[index]!.x - point.x) * step / steps,
        y: point.y + (to[index]!.y - point.y) * step / steps,
      })));
      await this.#page.waitForTimeout(16);
    }
    await this.send("touchEnd", []);
  }
}

/** Screen box of the whole page: it shows the UI zoom and the UI slide. */
async function uiBox(page: Page): Promise<{ x: number; y: number; width: number; height: number }> {
  return (await page.locator("#app").boundingBox())!;
}
async function center(locator: Locator): Promise<Point> {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
/**
 * Picture of the track view. It changes if, and only if, the track camera or the scene changes.
 * The last pixel row and column are left out: the view size is not a whole number of pixels, so
 * the frames cover them in part and their colour depends on the number of frames drawn.
 */
async function trackPicture(page: Page): Promise<string> {
  // Two frames, so a change of the camera is drawn.
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  return page.locator("#track-canvas").evaluate(element => {
    const canvas = element as HTMLCanvasElement, copy = document.createElement("canvas");
    copy.width = canvas.width - 1; copy.height = canvas.height - 1;
    copy.getContext("2d")!.drawImage(canvas, 0, 0);
    return copy.toDataURL();
  });
}
/** The browser rounds a layout size to 1/64 px, so the page box is compared to 0.1 px. */
async function expectUiBox(page: Page, x: number, y: number, zoom: number): Promise<void> {
  const box = await uiBox(page);
  expect(box.x).toBeCloseTo(x, 1);
  expect(box.y).toBeCloseTo(y, 1);
  expect(box.width).toBeCloseTo(VIEW.width * zoom, 1);
  expect(box.height).toBeCloseTo(VIEW.height * zoom, 1);
}
async function expectUiZoom(page: Page, zoom: number): Promise<void> {
  await expect.poll(async () => (await uiBox(page)).width).toBeCloseTo(VIEW.width * zoom, 1);
}

let fingers: Fingers;
let pageErrors: string[];

test.beforeEach(async ({ page }) => {
  pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.goto("/");
  await expect(page.locator("#engine-status")).toContainText("Verified center baseline", { timeout: 30_000 });
  fingers = new Fingers(await page.context().newCDPSession(page), page);
  // The whole page is on the screen.
  await expectUiBox(page, 0, 0, 1);
});

test.afterEach(() => { expect(pageErrors).toEqual([]); });

test("one finger scrolls a list and moves the track view", async ({ page }) => {
  const sidebar = page.locator(".sidebar");
  const start = await center(sidebar);
  await fingers.move([start], [{ x: start.x, y: start.y - 80 }]);
  await expect.poll(() => sidebar.evaluate(element => element.scrollTop)).toBeGreaterThan(50);
  // The slide is no tap: the track under the finger is not selected.
  await page.waitForTimeout(500);
  await expect(page.locator("#track-name")).toHaveText("Azure Switchback");

  const before = await trackPicture(page);
  const track = await center(page.locator("#track-canvas"));
  await fingers.move([track], [{ x: track.x + 60, y: track.y + 30 }]);
  expect(await trackPicture(page)).not.toBe(before);
  await expectUiBox(page, 0, 0, 1);
});

test("two fingers slide the whole page, on a list and on the track view", async ({ page }) => {
  const sidebar = page.locator(".sidebar");
  // There is nothing to slide while the whole page is on the screen.
  const fitted = await center(sidebar);
  await fingers.move([fitted, { x: fitted.x + 40, y: fitted.y }], [{ x: fitted.x, y: fitted.y - 60 }, { x: fitted.x + 40, y: fitted.y - 60 }]);
  await expectUiBox(page, 0, 0, 1);
  expect(await sidebar.evaluate(element => element.scrollTop)).toBe(0);

  await fingers.doubleTap({ x: 10, y: 60 });
  await expectUiZoom(page, 2);
  // The page point under the finger keeps its place.
  await expectUiBox(page, -10, -60, 2);

  // On a list: the page moves, the list does not scroll.
  const list = { x: 100, y: 300 };
  await fingers.move([list, { x: list.x + 50, y: list.y }], [{ x: list.x - 70, y: list.y - 90 }, { x: list.x - 20, y: list.y - 90 }]);
  const afterList = await uiBox(page);
  expect(afterList.x).toBeLessThan(-40);
  expect(afterList.y).toBeLessThan(-60);
  expect(await sidebar.evaluate(element => element.scrollTop)).toBe(0);

  // On the track view: the page moves, the track camera does not.
  const before = await trackPicture(page);
  const track = await center(page.locator("#track-canvas"));
  await fingers.move([track, { x: track.x + 50, y: track.y }], [{ x: track.x - 80, y: track.y - 40 }, { x: track.x - 30, y: track.y - 40 }]);
  const afterTrack = await uiBox(page);
  expect(afterTrack.x).toBeLessThan(afterList.x - 40);
  expect(afterTrack.y).toBeLessThan(afterList.y - 20);
  expect(await trackPicture(page)).toBe(before);
  await expectUiZoom(page, 2);

  // The page edges stop at the window edges.
  await fingers.move([{ x: 300, y: 200 }, { x: 350, y: 200 }], [{ x: 300 - 2000, y: 200 - 2000 }, { x: 350 - 2000, y: 200 - 2000 }]);
  await expectUiBox(page, -VIEW.width, -VIEW.height, 2);
});

test("a second finger that lands during a scroll stops the scroll and slides the page", async ({ page }) => {
  const sidebar = page.locator(".sidebar");
  await fingers.doubleTap({ x: 10, y: 60 });
  await expectUiZoom(page, 2);

  const one = { x: 100, y: 330 }, two = { x: 160, y: 330 };
  await fingers.send("touchStart", [one]);
  for (let step = 1; step <= 6; step++) {
    await fingers.send("touchMove", [{ x: one.x, y: one.y - 10 * step }]);
    await page.waitForTimeout(16);
  }
  await expect.poll(() => sidebar.evaluate(element => element.scrollTop)).toBeGreaterThan(20);
  const scrolled = await sidebar.evaluate(element => element.scrollTop);

  await fingers.send("touchStart", [{ x: one.x, y: one.y - 60 }, two]);
  for (let step = 1; step <= 8; step++) {
    await fingers.send("touchMove", [{ x: one.x, y: one.y - 60 - 10 * step }, { x: two.x, y: two.y - 10 * step }]);
    await page.waitForTimeout(16);
  }
  await fingers.send("touchEnd", []);
  await page.waitForTimeout(300);
  expect(await sidebar.evaluate(element => element.scrollTop)).toBe(scrolled);
  expect((await uiBox(page)).y).toBeLessThan(-60 - 40);
  // The list scrolls again after the gesture.
  await fingers.move([{ x: 100, y: 200 }], [{ x: 100, y: 160 }]);
  await expect.poll(() => sidebar.evaluate(element => element.scrollTop)).toBeGreaterThan(scrolled);
});

test("a touch that stops a running scroll selects nothing", async ({ page }) => {
  const sidebar = page.locator(".sidebar");
  const start = await center(sidebar);
  // A fast, short slide: the list scrolls on after the finger lifts.
  await fingers.send("touchStart", [start]);
  for (let step = 1; step <= 4; step++) await fingers.send("touchMove", [{ x: start.x, y: start.y - 15 * step }]);
  await fingers.send("touchEnd", []);
  const atRelease = await sidebar.evaluate(element => element.scrollTop);
  await expect.poll(() => sidebar.evaluate(element => element.scrollTop)).toBeGreaterThan(atRelease + 5);
  await fingers.tap(start);
  await page.waitForTimeout(600);
  await expect(page.locator("#track-name")).toHaveText("Azure Switchback");
});

test("a double tap zooms the page by 2 and operates nothing", async ({ page }) => {
  const play = page.locator("#play-button");

  // On a button: the page zooms, the button does not act.
  await fingers.doubleTap(await center(play));
  await expectUiZoom(page, 2);
  await page.waitForTimeout(500);
  await expect(play).toHaveText("▶ PLAY");
  await fingers.doubleTap(await center(play));
  await expectUiZoom(page, 1);
  await page.waitForTimeout(500);
  await expect(play).toHaveText("▶ PLAY");

  // On a track of the list and on the legend switch.
  await fingers.doubleTap(await center(page.locator(".track-card", { hasText: "Silver Delta" })));
  await expectUiZoom(page, 2);
  await fingers.doubleTap(await center(page.locator("#track-legend summary")));
  await expectUiZoom(page, 1);
  await page.waitForTimeout(500);
  await expect(page.locator("#track-name")).toHaveText("Azure Switchback");
  expect(await page.locator("#track-legend").evaluate(element => (element as HTMLDetailsElement).open)).toBe(true);

  // On the track view: the camera keeps its place. (A mouse double click fits the track.)
  const fittedPicture = await trackPicture(page);
  const track = await center(page.locator("#track-canvas"));
  await fingers.move([track], [{ x: track.x + 60, y: track.y + 30 }]);
  const movedPicture = await trackPicture(page);
  expect(movedPicture).not.toBe(fittedPicture);
  await fingers.doubleTap(track);
  await expectUiZoom(page, 2);
  await fingers.doubleTap(track);
  await expectUiZoom(page, 1);
  expect(await trackPicture(page)).toBe(movedPicture);

  // On a list of choices: the list does not open and keeps its value.
  await page.evaluate(() => {
    const original = HTMLSelectElement.prototype.showPicker;
    const calls: string[] = [];
    (window as unknown as { pickerCalls: string[] }).pickerCalls = calls;
    HTMLSelectElement.prototype.showPicker = function showPicker(this: HTMLSelectElement): void {
      try { original.call(this); calls.push(this.id); } catch (error) { calls.push(`${this.id} failed: ${String(error)}`); throw error; }
    };
  });
  const speed = page.locator("#speed-select");
  await fingers.doubleTap(await center(speed));
  await expectUiZoom(page, 2);
  await fingers.doubleTap(await center(speed));
  await expectUiZoom(page, 1);
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as unknown as { pickerCalls: string[] }).pickerCalls)).toEqual([]);
  await expect(speed).toHaveValue("1");
});

test("a single tap operates the control after the double-tap time", async ({ page }) => {
  const play = page.locator("#play-button");
  await fingers.tap(await center(play));
  await expect(play).toHaveText("Ⅱ PAUSE");
  await fingers.tap(await center(play));
  await expect(play).toHaveText("▶ PLAY");

  // A tap on a list of choices opens it by script; the browser must accept that.
  await page.evaluate(() => {
    const original = HTMLSelectElement.prototype.showPicker;
    const calls: string[] = [];
    (window as unknown as { pickerCalls: string[] }).pickerCalls = calls;
    HTMLSelectElement.prototype.showPicker = function showPicker(this: HTMLSelectElement): void {
      try { original.call(this); calls.push(this.id); } catch (error) { calls.push(`${this.id} failed: ${String(error)}`); throw error; }
    };
  });
  await fingers.tap(await center(page.locator("#speed-select")));
  await expect.poll(() => page.evaluate(() => (window as unknown as { pickerCalls: string[] }).pickerCalls)).toEqual(["speed-select"]);

  await page.keyboard.press("Escape");

  // A tap on a number field is the browser's: the field takes the focus at once.
  const mass = page.locator("#setting-massKg");
  await fingers.tap(await center(mass));
  await expect(mass).toBeFocused();
  // The next tap elsewhere takes the focus away, as a click does, so the field stores its value.
  await fingers.tap(await center(page.locator(".configuration-head h1")));
  await expect(mass).not.toBeFocused();

  // A tap works on the zoomed page too.
  await fingers.doubleTap({ x: 10, y: 60 });
  await expectUiZoom(page, 2);
  await fingers.tap(await center(page.locator(".track-card", { hasText: "Silver Delta" })));
  await expect(page.locator("#track-name")).toHaveText("Silver Delta");
  await expect(page.locator("#engine-status")).toContainText("Verified center baseline", { timeout: 30_000 });
});

test("two fingers that change their distance zoom the track view only", async ({ page }) => {
  const before = await trackPicture(page);
  const track = await center(page.locator("#track-canvas"));
  await fingers.move(
    [{ x: track.x - 20, y: track.y }, { x: track.x + 20, y: track.y }],
    [{ x: track.x - 80, y: track.y }, { x: track.x + 80, y: track.y }],
  );
  expect(await trackPicture(page)).not.toBe(before);
  await expectUiBox(page, 0, 0, 1);

  // On another element the same movement does nothing: the page has no free zoom.
  const sidebar = await center(page.locator(".sidebar"));
  const zoomed = await trackPicture(page);
  await fingers.move(
    [{ x: sidebar.x - 15, y: sidebar.y }, { x: sidebar.x + 15, y: sidebar.y }],
    [{ x: sidebar.x - 50, y: sidebar.y }, { x: sidebar.x + 50, y: sidebar.y }],
  );
  await expectUiBox(page, 0, 0, 1);
  expect(await trackPicture(page)).toBe(zoomed);
});
