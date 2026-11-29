/**
 * UI view: the one transform between layout pixels and screen pixels.
 *
 * The page design needs MIN_WIDTH x MIN_HEIGHT layout pixels. In a smaller
 * window (a phone) the layout keeps that size and the whole page is scaled
 * down until it fits ("fit"). A double tap multiplies the scale by
 * ZOOM_FACTOR ("zoom"), and a two-finger slide moves the scaled page ("pan").
 *
 * The transform is on the root element only. The layout does not change when
 * the UI zooms or slides, so the track view, the chart and every control
 * keep their state.
 *
 * Contract: `layoutBox` is the only place that reads the screen box of an
 * element, and `pixelRatio` is the only source of the canvas resolution.
 * `tests/unit/ui-view.test.ts` fails if another module does it directly.
 */

export const MIN_WIDTH = 1024;
export const MIN_HEIGHT = 700;
export const ZOOM_FACTOR = 2;
const ZOOM_TIME_MS = 160;

let root: HTMLElement | null = null;
/** Screen pixels per layout pixel = fit * zoom. */
let fit = 1, zoom = 1;
/** Screen position of the top left corner of the page; never positive. */
let panX = 0, panY = 0;
let zoomedIn = false, animation = 0;

/** Layout size and scale that make the page fill a window of the given size. */
export function fitLayout(viewWidth: number, viewHeight: number): { scale: number; width: number; height: number } {
  const scale = Math.min(1, viewWidth / MIN_WIDTH, viewHeight / MIN_HEIGHT);
  return { scale, width: viewWidth / scale, height: viewHeight / scale };
}

export interface LayoutBox {
  /** Top left corner on the screen (client coordinates of a pointer or touch). */
  left: number;
  top: number;
  /** Size in layout pixels: the size that the element has for its own drawing. */
  width: number;
  height: number;
  /** Screen pixels per layout pixel. */
  scale: number;
}

/** Box of an element: position on the screen, size in layout pixels. */
export function layoutBox(element: Pick<Element, "getBoundingClientRect">): LayoutBox {
  const rect = element.getBoundingClientRect(), scale = fit * zoom;
  return { left: rect.left, top: rect.top, width: rect.width / scale, height: rect.height / scale, scale };
}

/** Device pixels per layout pixel, for the backing store of a canvas. It is constant during a zoom change. */
export function pixelRatio(): number {
  return (window.devicePixelRatio || 1) * fit * (zoomedIn || zoom > 1 ? ZOOM_FACTOR : 1);
}

function apply(): void {
  if (!root) return;
  const view = document.documentElement, scale = fit * zoom;
  // The scaled page is `zoom` windows wide and high, and it always covers the window.
  panX = Math.min(0, Math.max(view.clientWidth * (1 - zoom), panX));
  panY = Math.min(0, Math.max(view.clientHeight * (1 - zoom), panY));
  root.style.transform = scale === 1 && panX === 0 && panY === 0 ? "" : `translate(${panX}px,${panY}px) scale(${scale})`;
}

/**
 * Size the page for the present window. Call it at start and on each window
 * resize, before any code that reads a size.
 */
export function layoutUi(element: HTMLElement): void {
  root = element;
  const view = document.documentElement, layout = fitLayout(view.clientWidth, view.clientHeight);
  fit = layout.scale;
  // At scale 1 the style sheet sizes the page (100 % of the window).
  root.style.width = fit < 1 ? `${layout.width}px` : "";
  root.style.height = fit < 1 ? `${layout.height}px` : "";
  apply();
}

/** Move the scaled page by a screen distance. The page edges stop at the window edges. */
export function slideUi(dx: number, dy: number): void {
  cancelAnimationFrame(animation);
  zoom = zoomedIn ? ZOOM_FACTOR : 1;
  panX += dx; panY += dy;
  apply();
}

/** Zoom the page in by ZOOM_FACTOR about a screen point, or back out to the fitted page. */
export function toggleUiZoom(x: number, y: number): void {
  zoomedIn = !zoomedIn;
  const from = zoom, to = zoomedIn ? ZOOM_FACTOR : 1, started = performance.now();
  // The page point under (x, y) stays there, as far as the page edges permit.
  const pageX = (x - panX) / from, pageY = (y - panY) / from;
  const step = (now: number): void => {
    const t = Math.min(1, Math.max(0, (now - started) / ZOOM_TIME_MS));
    zoom = from + (to - from) * t;
    panX = x - pageX * zoom; panY = y - pageY * zoom;
    apply();
    if (t < 1) animation = requestAnimationFrame(step);
  };
  cancelAnimationFrame(animation);
  animation = requestAnimationFrame(step);
}
