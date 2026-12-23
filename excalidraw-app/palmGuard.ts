/** ignore new touches this soon after the pen lifts (between letters) */
const PEN_COOLDOWN = 500;

const isCanvas = (event: Event) => event.target instanceof HTMLCanvasElement;

/**
 * Keeps a resting palm from getting in the way of the pen.
 *
 * The editor counts every pointer the same way: with a palm on the screen,
 * the pen is a second finger (a pinch), so it doesn't draw, and a palm landing
 * mid-stroke cuts the stroke off. Here, once the pen touches the canvas,
 * touches are taken away from the editor until they lift.
 */
export const installPalmGuard = () => {
  /** touches on the canvas, and whether the editor doesn't see them */
  const touches = new Map<number, { target: EventTarget; blocked: boolean }>();
  let penId: number | null = null;
  let lastPenTime = -Infinity;
  let isCancelling = false;

  const hasBlockedTouch = () =>
    [...touches.values()].some((touch) => touch.blocked);

  const onPointerDown = (event: PointerEvent) => {
    if (!isCanvas(event)) {
      return;
    }
    if (event.pointerType === "pen") {
      penId = event.pointerId;
      for (const [pointerId, touch] of touches) {
        if (!touch.blocked) {
          touch.blocked = true;
          // the editor saw it land: end it there
          isCancelling = true;
          touch.target.dispatchEvent(
            new PointerEvent("pointercancel", {
              bubbles: true,
              composed: true,
              pointerId,
              pointerType: "touch",
              clientX: event.clientX,
              clientY: event.clientY,
            }),
          );
          isCancelling = false;
        }
      }
    } else if (event.pointerType === "touch") {
      const blocked =
        penId !== null || performance.now() - lastPenTime < PEN_COOLDOWN;
      touches.set(event.pointerId, { target: event.target!, blocked });
      if (blocked) {
        event.stopPropagation();
      }
    }
  };

  const onPointerMove = (event: PointerEvent) => {
    if (touches.get(event.pointerId)?.blocked) {
      event.stopPropagation();
    }
  };

  const onPointerEnd = (event: PointerEvent) => {
    if (isCancelling) {
      return;
    }
    if (event.pointerId === penId) {
      penId = null;
      lastPenTime = performance.now();
      return;
    }
    if (touches.get(event.pointerId)?.blocked) {
      event.stopPropagation();
    }
    touches.delete(event.pointerId);
  };

  // double-tap and (Safari) pinch handling, which would count the palm too
  const onTouchOrGesture = (event: Event) => {
    if (isCanvas(event) && hasBlockedTouch()) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const listeners: [string, (event: any) => void][] = [
    ["pointerdown", onPointerDown],
    ["pointermove", onPointerMove],
    ["pointerup", onPointerEnd],
    ["pointercancel", onPointerEnd],
    ["touchstart", onTouchOrGesture],
    ["gesturestart", onTouchOrGesture],
    ["gesturechange", onTouchOrGesture],
  ];
  const options = { capture: true, passive: false };
  listeners.forEach(([type, listener]) =>
    window.addEventListener(type, listener, options),
  );
  return () =>
    listeners.forEach(([type, listener]) =>
      window.removeEventListener(type, listener, options),
    );
};
