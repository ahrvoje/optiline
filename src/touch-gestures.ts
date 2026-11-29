/**
 * Touch gestures: one recognizer for all touch input of the page.
 *
 * A touch sequence (first finger down to last finger up) is exactly one of:
 *
 *   tap         one finger, no movement. It operates the control under the
 *               finger, but only after DOUBLE_TAP_MS without a second tap.
 *   double tap  two taps at one place. It calls `doubleTap` and nothing else:
 *               no control sees the first or the second tap.
 *   drag        one finger moves on a surface: the surface gets begin/move/end.
 *   scroll      one finger moves on another element: the browser scrolls.
 *   slide       two fingers move together, on any element: `slide`.
 *   pinch       two fingers on one surface change their distance: the surface
 *               gets `pinch`.
 *
 * Structure that holds this:
 * - Pointer events of a touch stop at the window. A mouse handler of the page
 *   never sees a touch.
 * - The default of each touchend is cancelled, so the browser makes no click
 *   from a touch. The delayed tap is the only way from a touch to a control.
 * - A two-finger gesture locks to slide or to pinch at its first clear movement.
 * - While two fingers are down, the list under the first finger cannot scroll:
 *   moves are cancelled, and a scroll that has started already is stopped.
 * - Exception: on a text field the browser handles a one-finger touch itself
 *   (focus, keyboard, text selection).
 *
 * Positions are client coordinates in CSS pixels.
 */

export interface TouchSurface {
  begin(x: number, y: number): void;
  move(x: number, y: number): void;
  end(x: number, y: number): void;
  cancel(): void;
  /** A single tap on the surface. */
  tap?(x: number, y: number): void;
  /** Two fingers changed their distance by `factor` about the point (x, y). */
  pinch?(x: number, y: number, factor: number): void;
}

export interface TouchGestureHost {
  /** Elements that take a one-finger drag themselves. */
  surfaces: Map<Element, TouchSurface>;
  /** Two fingers moved together by a screen distance. */
  slide(dx: number, dy: number): void;
  doubleTap(x: number, y: number): void;
}

/** A finger that moves less than this has not moved. */
const SLOP_PX = 10;
/** A finger that stays down longer than this is not a tap. */
const TAP_MAX_MS = 500;
/** The second tap of a double tap starts no later than this after the first tap, and no farther away. */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 40;
/** A touch this soon after a scroll movement stops the scroll; it is not a tap. */
const SCROLL_STOP_MS = 150;

type Kind = "idle" | "native" | "tap" | "drag" | "scroll" | "two" | "slide" | "pinch";
interface Tap { target: Element; x: number; y: number; timer: number; }

export function bindTouchGestures(host: TouchGestureHost): void {
  let kind: Kind = "idle", target: Element = document.body, surface: TouchSurface | null = null;
  let startX = 0, startY = 0, startTime = 0;
  /** Two-finger gesture: the two touch identifiers, where the gesture started, and its last state. */
  let first = 0, second = 0, pinchSurface: TouchSurface | null = null;
  let startCenterX = 0, startCenterY = 0, startDistance = 0, centerX = 0, centerY = 0, distance = 0;
  /** The list that cannot scroll while two fingers are down. */
  let locked: HTMLElement | null = null;
  /** A tap that waits for a possible second tap. */
  let pending: Tap | null = null;
  let lastScroll = -Infinity;
  /** False after the browser refused to open a list by script: then it opens lists itself. */
  let pickerWorks = "showPicker" in HTMLSelectElement.prototype;

  const isTextField = (element: Element): boolean =>
    element instanceof HTMLTextAreaElement
    || (element instanceof HTMLInputElement && element.type !== "checkbox" && element.type !== "radio")
    || (element instanceof HTMLSelectElement && !pickerWorks);

  /** Do what a click of the browser does: move the focus away, then operate the control. */
  function deliver(tap: Tap): void {
    if (!tap.target.isConnected) return;
    // A changed number field stores its value when it loses the focus.
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && !active.contains(tap.target)) active.blur();
    const tapped = host.surfaces.get(tap.target);
    if (tapped) { tapped.tap?.(tap.x, tap.y); return; }
    if (tap.target instanceof HTMLSelectElement) {
      if (tap.target.disabled) return;
      try { tap.target.focus(); tap.target.showPicker(); } catch { pickerWorks = false; }
      return;
    }
    for (let element: Element | null = tap.target; element; element = element.parentElement) {
      if (element instanceof HTMLElement) { element.click(); return; }
    }
  }
  /** The waiting tap was a single tap. */
  function flush(): void {
    const tap = pending;
    pending = null;
    if (tap) { clearTimeout(tap.timer); deliver(tap); }
  }
  /** Stop the scroll that the browser may have started with the first finger. */
  function lockScroll(): void {
    if (locked) return;
    for (let element: Element | null = target; element; element = element.parentElement) {
      if (!(element instanceof HTMLElement)) continue;
      const style = getComputedStyle(element);
      if (/auto|scroll/.test(style.overflowX + style.overflowY)) {
        locked = element;
        element.style.overflow = "hidden";
        return;
      }
    }
  }
  function unlockScroll(): void {
    if (locked) locked.style.overflow = "";
    locked = null;
  }
  function find(touches: TouchList, identifier: number): Touch | null {
    for (const touch of touches) if (touch.identifier === identifier) return touch;
    return null;
  }

  for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
    window.addEventListener(type, event => {
      if ((event as PointerEvent).pointerType === "touch") event.stopImmediatePropagation();
    }, true);
  }
  document.addEventListener("scroll", () => { lastScroll = performance.now(); }, { capture: true, passive: true });

  document.addEventListener("touchstart", event => {
    const touches = event.touches;
    if (touches.length === 1) {
      const touch = touches[0]!;
      target = touch.target as Element;
      surface = host.surfaces.get(target) ?? null;
      startX = touch.clientX; startY = touch.clientY; startTime = event.timeStamp;
      // The waiting tap stays until this touch shows what it is.
      if (pending) clearTimeout(pending.timer);
      kind = isTextField(target) ? "native" : performance.now() - lastScroll < SCROLL_STOP_MS ? "scroll" : "tap";
      if (kind !== "tap") flush();
    } else if (touches.length === 2 && kind !== "two" && kind !== "slide" && kind !== "pinch") {
      if (kind === "drag") surface!.cancel();
      flush();
      lockScroll();
      const a = touches[0]!, b = touches[1]!, both = host.surfaces.get(a.target as Element);
      first = a.identifier; second = b.identifier;
      pinchSurface = both?.pinch && a.target === b.target ? both : null;
      startCenterX = (a.clientX + b.clientX) / 2; startCenterY = (a.clientY + b.clientY) / 2;
      startDistance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      kind = "two";
    }
  }, { capture: true, passive: true });

  document.addEventListener("touchmove", event => {
    if (kind === "two" || kind === "slide" || kind === "pinch") {
      // No scroll and no zoom of the browser while two fingers are down.
      if (event.cancelable) event.preventDefault();
      const a = find(event.touches, first), b = find(event.touches, second);
      if (!a || !b) return;
      const x = (a.clientX + b.clientX) / 2, y = (a.clientY + b.clientY) / 2;
      const spread = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (kind === "two") {
        const moved = Math.hypot(x - startCenterX, y - startCenterY), spreadChange = Math.abs(spread - startDistance);
        if (Math.max(moved, spreadChange) < SLOP_PX) return;
        kind = pinchSurface && spreadChange > moved ? "pinch" : "slide";
      } else if (kind === "slide") host.slide(x - centerX, y - centerY);
      else if (distance > 0) pinchSurface!.pinch!(x, y, spread / distance);
      centerX = x; centerY = y; distance = spread;
      return;
    }
    // The finger that is left of a two-finger gesture does nothing.
    if (kind === "idle" && event.cancelable) event.preventDefault();
    const touch = event.touches[0];
    if (!touch) return;
    if (kind === "tap") {
      // A move that cannot be cancelled is a scroll of the browser.
      if (event.cancelable && Math.hypot(touch.clientX - startX, touch.clientY - startY) < SLOP_PX) return;
      kind = surface && event.cancelable ? "drag" : "scroll";
      flush();
      if (kind === "drag") surface!.begin(startX, startY);
    }
    if (kind === "drag") surface!.move(touch.clientX, touch.clientY);
  }, { capture: true, passive: false });

  const finish = (event: TouchEvent): void => {
    if (kind !== "native" && event.cancelable) event.preventDefault();
    const twoFingers = kind === "two" || kind === "slide" || kind === "pinch";
    if (twoFingers && !(find(event.touches, first) && find(event.touches, second))) kind = "idle";
    if (event.touches.length > 0) return;
    unlockScroll();
    const touch = event.changedTouches[0]!, cancelled = event.type === "touchcancel";
    if (kind === "drag") {
      if (cancelled) surface!.cancel();
      else surface!.end(touch.clientX, touch.clientY);
    }
    if (kind === "tap" && !cancelled && event.timeStamp - startTime <= TAP_MAX_MS) {
      const before = pending, tap: Tap = { target, x: startX, y: startY, timer: 0 };
      pending = null;
      if (before && Math.hypot(tap.x - before.x, tap.y - before.y) <= DOUBLE_TAP_PX) host.doubleTap(tap.x, tap.y);
      else {
        if (before) deliver(before);
        tap.timer = window.setTimeout(flush, DOUBLE_TAP_MS);
        pending = tap;
      }
    } else flush();
    kind = "idle";
  };
  document.addEventListener("touchend", finish, { capture: true, passive: false });
  document.addEventListener("touchcancel", finish, { capture: true, passive: false });
}
