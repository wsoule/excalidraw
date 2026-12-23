import { isNativeHost } from "../data/nativeHost";

const SWIPE_THRESHOLD = 50;
const TAP_DISTANCE = 20;
/** longer is a resting palm */
const TAP_TIME = 500;
/** ignore fingers this soon after using the pen (resting palm) */
const PALM_GUARD_TIME = 1000;
const PEN_SEEN_STORAGE_KEY = "excalidraw-presentation-pen";

let penSeen: boolean | null = null;

/**
 * With a pen around, fingers change slides and the pen uses the selected tool.
 * (Without one, e.g. on a phone, fingers have to do both.)
 */
export const areFingersForNavigation = () => {
  if (penSeen === null) {
    try {
      penSeen = localStorage.getItem(PEN_SEEN_STORAGE_KEY) === "true";
    } catch {
      penSeen = false;
    }
  }
  return penSeen || isNativeHost();
};

type PointerLike = {
  pointerId: number;
  clientX: number;
  clientY: number;
};

/** Tells taps and swipes with a finger from a palm resting on the screen. */
export class FingerNavigation {
  private start: (PointerLike & { time: number }) | null = null;
  private down = new Set<number>();
  private lastPenTime = -Infinity;

  /** call when the pen touches or leaves the screen */
  penUsed(now = performance.now()) {
    this.lastPenTime = now;
    // (a palm that landed before the pen)
    this.start = null;
    if (!penSeen) {
      penSeen = true;
      try {
        localStorage.setItem(PEN_SEEN_STORAGE_KEY, "true");
      } catch {}
    }
  }

  fingerDown(event: PointerLike, now = performance.now()) {
    this.down.add(event.pointerId);
    this.start =
      this.down.size > 1 || now - this.lastPenTime < PALM_GUARD_TIME
        ? null
        : {
            pointerId: event.pointerId,
            clientX: event.clientX,
            clientY: event.clientY,
            time: now,
          };
  }

  fingerCancel(event: PointerLike) {
    this.down.delete(event.pointerId);
    this.start = null;
  }

  /** @returns where to go: tap left/right side, or swipe */
  fingerUp(
    event: PointerLike,
    now = performance.now(),
  ): "next" | "prev" | null {
    this.down.delete(event.pointerId);
    const { start } = this;
    if (start?.pointerId !== event.pointerId) {
      return null;
    }
    this.start = null;
    const dx = event.clientX - start.clientX;
    const dy = event.clientY - start.clientY;
    if (Math.abs(dx) > SWIPE_THRESHOLD && Math.abs(dx) > Math.abs(dy)) {
      return dx < 0 ? "next" : "prev";
    }
    if (Math.hypot(dx, dy) > TAP_DISTANCE || now - start.time > TAP_TIME) {
      return null;
    }
    return event.clientX < window.innerWidth / 3 ? "prev" : "next";
  }
}
