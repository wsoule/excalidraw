import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type {
  AppState,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";

import type { Slide } from "./slides";

/** body class while a live slide is shown: hides the editor's UI */
const LIVE_BODY_CLASS = "presentation-live";

export type ScreenRect = {
  slideId: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

type SavedView = Pick<
  AppState,
  | "scrollX"
  | "scrollY"
  | "zoom"
  | "frameRendering"
  | "scrollConstraints"
  | "openSidebar"
  | "zenModeEnabled"
>;

const getScreenRect = (
  api: ExcalidrawImperativeAPI,
  frameId: string,
): ScreenRect | null => {
  const frame = api
    .getSceneElements()
    .find((element) => element.id === frameId);
  if (!frame) {
    return null;
  }
  const { scrollX, scrollY, zoom, offsetLeft, offsetTop } = api.getAppState();
  return {
    slideId: frameId,
    x: (frame.x + scrollX) * zoom.value + offsetLeft,
    y: (frame.y + scrollY) * zoom.value + offsetTop,
    width: frame.width * zoom.value,
    height: frame.height * zoom.value,
  };
};

/**
 * Live slides are presented as the editor's own canvas (behind the
 * presenter, which turns see-through), locked to the slide's frame, so
 * things on it can be dragged and the changes are part of the drawing.
 *
 * `slide` is the live slide shown now or next to it: moving the canvas takes a
 * few frames, so it's done ahead, behind the picture of the current slide. It
 * stays there (`null` changes nothing) until another one is needed.
 *
 * Returns which slide the canvas is ready to show and where it is on screen
 * (to black out everything around it). Restores the editor's view when the
 * presentation ends.
 */
export const useLiveSlide = (
  api: ExcalidrawImperativeAPI | null,
  slide: Slide | null,
): ScreenRect | null => {
  const [rect, setRect] = useState<ScreenRect | null>(null);
  const savedRef = useRef<SavedView | null>(null);
  const [slideId, setSlideId] = useState<string | null>(null);
  if (slide && slide.id !== slideId) {
    setSlideId(slide.id);
  }

  // the view as it was before presenting, restored at the end
  useEffect(() => {
    if (!api) {
      return;
    }
    return () => {
      const saved = savedRef.current;
      document.body.classList.remove(LIVE_BODY_CLASS);
      if (saved) {
        savedRef.current = null;
        api.updateScene({ appState: saved });
      }
    };
  }, [api]);

  useLayoutEffect(() => {
    if (!api || !slideId) {
      return;
    }

    if (!savedRef.current) {
      const appState = api.getAppState();
      savedRef.current = {
        scrollX: appState.scrollX,
        scrollY: appState.scrollY,
        zoom: appState.zoom,
        frameRendering: appState.frameRendering,
        scrollConstraints: appState.scrollConstraints,
        openSidebar: appState.openSidebar,
        zenModeEnabled: appState.zenModeEnabled,
      };
    }

    document.body.classList.add(LIVE_BODY_CLASS);
    const appState = api.getAppState();
    api.updateScene({
      appState: {
        selectedElementIds: {},
        // a docked sidebar would make the canvas narrower than the screen
        openSidebar: null,
        zenModeEnabled: true,
        frameRendering: {
          ...appState.frameRendering,
          enabled: true,
          clip: true,
          name: false,
          outline: false,
        },
      },
    });
    api.setActiveTool({ type: "selection" });

    let cancelled = false;
    // after the editor has laid out without the sidebar
    const frame = requestAnimationFrame(() => {
      if (cancelled) {
        return;
      }
      api.setViewport({
        target: slideId,
        fit: "contain",
        animation: false,
        lock: { scroll: true, zoom: true, overscroll: false },
      });
      // the editor renders in the next frame; ready once that's done
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!cancelled) {
            setRect(getScreenRect(api, slideId));
          }
        }),
      );
    });

    const onResize = () => {
      api.setViewport({
        target: slideId,
        fit: "contain",
        animation: false,
        lock: { scroll: true, zoom: true, overscroll: false },
      });
      requestAnimationFrame(() => setRect(getScreenRect(api, slideId)));
    };
    window.addEventListener("resize", onResize);

    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", onResize);
    };
  }, [api, slideId]);

  return rect;
};
