import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import {
  getCommonBounds,
  isFrameLikeElement,
  newElementWith,
} from "@excalidraw/element";

import type { ExcalidrawElement } from "@excalidraw/element/types";

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { areFingersForNavigation } from "./fingerNavigation";

import type { FingerNavigation } from "./fingerNavigation";

/** how far (px on screen) a finger may miss a thing and still grab it */
const GRAB_SLOP = 16;

type Point = { x: number; y: number };

/** What moves as one: a group, or an element with its label. */
export type Draggable = {
  ids: ReadonlySet<string>;
  bounds: readonly [number, number, number, number];
};

/** Everything on a slide that can be dragged (not locked), back to front. */
export const getDraggables = (
  elements: readonly ExcalidrawElement[],
  slideId: string,
): Draggable[] => {
  const units = new Map<string, ExcalidrawElement[]>();
  for (const element of elements) {
    if (
      element.isDeleted ||
      isFrameLikeElement(element) ||
      element.frameId !== slideId
    ) {
      continue;
    }
    const container =
      element.type === "text" && element.containerId
        ? elements.find(({ id }) => id === element.containerId) ?? element
        : element;
    // the outermost group
    const key =
      container.groupIds[container.groupIds.length - 1] ?? container.id;
    const unit = units.get(key);
    unit ? unit.push(element) : units.set(key, [element]);
  }
  return [...units.values()]
    .filter((unit) => !unit.some((element) => element.locked))
    .map((unit) => ({
      ids: new Set(unit.map((element) => element.id)),
      bounds: getCommonBounds(unit),
    }));
};

/**
 * What a touch grabs: anywhere on a thing counts, not just its lines. The
 * smallest wins, so little things on top of big ones can be picked up.
 */
export const pickDraggable = (
  draggables: readonly Draggable[],
  { x, y }: Point,
  slop: number,
): Draggable | null => {
  const pick = (pad: number) => {
    let best: Draggable | null = null;
    let bestArea = Infinity;
    for (const draggable of draggables) {
      const [x1, y1, x2, y2] = draggable.bounds;
      const area = (x2 - x1) * (y2 - y1);
      if (
        x >= x1 - pad &&
        x <= x2 + pad &&
        y >= y1 - pad &&
        y <= y2 + pad &&
        area <= bestArea
      ) {
        best = draggable;
        bestArea = area;
      }
    }
    return best;
  };
  return pick(0) ?? pick(slop);
};

/** Limits a move so the middle of the thing stays on the slide. */
export const clampMove = (
  [x1, y1, x2, y2]: Draggable["bounds"],
  frame: { x: number; y: number; width: number; height: number },
  { x, y }: Point,
): Point => {
  const centerX = (x1 + x2) / 2;
  const centerY = (y1 + y2) / 2;
  const clamp = (value: number, min: number, max: number) =>
    Math.max(min, Math.min(max, value));
  return {
    x: clamp(centerX + x, frame.x, frame.x + frame.width) - centerX,
    y: clamp(centerY + y, frame.y, frame.y + frame.height) - centerY,
  };
};

/**
 * Drags things on a live slide. The editor doesn't see these pointers: its
 * own handling comes with resize handles, box selection and double-tap to
 * type, which get in the way when presenting.
 */
export const startLiveDrag = (
  api: ExcalidrawImperativeAPI,
  slideId: string,
  fingers: FingerNavigation,
  /** tapped or swiped with a finger */
  onNavigate: (direction: "next" | "prev") => void,
) => {
  let active: {
    pointerId: number;
    start: Point;
    draggable: Draggable | null;
    originals: Map<string, Point>;
    move: Point;
  } | null = null;
  let animationFrame = 0;

  const isCanvas = (event: Event) => event.target instanceof HTMLCanvasElement;

  const moveTo = (
    move: Point,
    captureUpdate: typeof CaptureUpdateAction[keyof typeof CaptureUpdateAction],
  ) => {
    const originals = active?.originals;
    if (!originals?.size) {
      return;
    }
    api.updateScene({
      elements: api.getSceneElementsIncludingDeleted().map((element) => {
        const original = originals.get(element.id);
        return original
          ? newElementWith(element, {
              x: original.x + move.x,
              y: original.y + move.y,
            })
          : element;
      }),
      captureUpdate,
    });
  };

  /** the whole drag becomes one undo step */
  const finish = () => {
    cancelAnimationFrame(animationFrame);
    animationFrame = 0;
    if (active && (active.move.x || active.move.y)) {
      // undo only records what differs from the current scene, which already
      // shows the move, so start over from where it was (nothing's painted
      // in between)
      moveTo({ x: 0, y: 0 }, CaptureUpdateAction.NEVER);
      moveTo(active.move, CaptureUpdateAction.IMMEDIATELY);
    }
  };

  const onPointerDown = (event: PointerEvent) => {
    if (!isCanvas(event)) {
      return;
    }
    event.stopPropagation();
    if (event.pointerType === "pen") {
      fingers.penUsed();
      // (never stuck on a pointer whose end got lost)
      finish();
      active = null;
    }
    if (active || event.button > 0) {
      return;
    }
    if (event.pointerType === "touch") {
      fingers.fingerDown(event);
      if (areFingersForNavigation()) {
        return;
      }
    }
    const elements = api.getSceneElements();
    const { scrollX, scrollY, zoom, offsetLeft, offsetTop } = api.getAppState();
    const draggable = pickDraggable(
      getDraggables(elements, slideId),
      {
        x: (event.clientX - offsetLeft) / zoom.value - scrollX,
        y: (event.clientY - offsetTop) / zoom.value - scrollY,
      },
      GRAB_SLOP / zoom.value,
    );
    active = {
      pointerId: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      draggable,
      originals: new Map(
        elements
          .filter((element) => draggable?.ids.has(element.id))
          .map((element) => [element.id, { x: element.x, y: element.y }]),
      ),
      move: { x: 0, y: 0 },
    };
  };

  const updateMove = (event: PointerEvent) => {
    const frame = api.getSceneElements().find(({ id }) => id === slideId);
    if (!active?.draggable || !frame) {
      return;
    }
    const zoom = api.getAppState().zoom.value;
    active.move = clampMove(active.draggable.bounds, frame, {
      x: (event.clientX - active.start.x) / zoom,
      y: (event.clientY - active.start.y) / zoom,
    });
  };

  const onPointerMove = (event: PointerEvent) => {
    if (active?.pointerId !== event.pointerId) {
      return;
    }
    event.stopPropagation();
    if (active.draggable) {
      updateMove(event);
      animationFrame ||= requestAnimationFrame(() => {
        animationFrame = 0;
        if (active) {
          moveTo(active.move, CaptureUpdateAction.EVENTUALLY);
        }
      });
    }
  };

  const onPointerUp = (event: PointerEvent) => {
    const isActive = active?.pointerId === event.pointerId;
    if (!isActive && !isCanvas(event)) {
      return;
    }
    event.stopPropagation();
    if (event.pointerType === "pen") {
      fingers.penUsed();
    } else if (event.pointerType === "touch") {
      if (event.type === "pointercancel") {
        fingers.fingerCancel(event);
      } else {
        const direction = fingers.fingerUp(event);
        if (direction && !active?.draggable) {
          onNavigate(direction);
        }
      }
    }
    if (!active || !isActive) {
      return;
    }
    if (active.draggable) {
      if (event.type === "pointerup") {
        updateMove(event);
      }
      finish();
    }
    active = null;
  };

  const swallow = (event: Event) => {
    if (isCanvas(event)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const options = { capture: true } as const;
  const nonPassive = { capture: true, passive: false } as const;
  window.addEventListener("pointerdown", onPointerDown, options);
  window.addEventListener("pointermove", onPointerMove, options);
  window.addEventListener("pointerup", onPointerUp, options);
  window.addEventListener("pointercancel", onPointerUp, options);
  window.addEventListener("dblclick", swallow, options);
  window.addEventListener("contextmenu", swallow, options);
  window.addEventListener("touchstart", swallow, nonPassive);

  return () => {
    // (e.g. the slide changed mid-drag: keep what was moved)
    finish();
    active = null;
    window.removeEventListener("pointerdown", onPointerDown, options);
    window.removeEventListener("pointermove", onPointerMove, options);
    window.removeEventListener("pointerup", onPointerUp, options);
    window.removeEventListener("pointercancel", onPointerUp, options);
    window.removeEventListener("dblclick", swallow, options);
    window.removeEventListener("contextmenu", swallow, options);
    window.removeEventListener("touchstart", swallow, nonPassive);
  };
};
