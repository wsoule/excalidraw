import { serializeAsJSON } from "@excalidraw/excalidraw/data/json";
import { restoreElements } from "@excalidraw/excalidraw/data/restore";
import { API } from "@excalidraw/excalidraw/tests/helpers/api";
import { vi } from "vitest";

import type { ExcalidrawElement } from "@excalidraw/element/types";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { createImagePdf } from "../presentation/pdf";
import {
  getSlides,
  isSlideReplayEnabled,
  insertSlideAfter,
  isSlideLive,
  moveSlide,
  removeSlideShowing,
  setReplayEnabled,
  setSlideLive,
  setSlideReplayEnabled,
} from "../presentation/slides";

// `API.createElement()` doesn't support `customData`
const withCustomData = <T extends ExcalidrawElement>(
  element: T,
  customData: ExcalidrawElement["customData"],
): T => ({ ...element, customData });

const frame = (id: string, presentationIndex?: number) =>
  withCustomData(
    API.createElement({ type: "frame", id }),
    presentationIndex === undefined ? undefined : { presentationIndex },
  );

const ids = (elements: readonly ExcalidrawElement[]) =>
  elements.map((element) => element.id);

describe("getSlides", () => {
  it("uses scene order for frames without an explicit order", () => {
    const elements = [
      frame("a"),
      API.createElement({ type: "rectangle", id: "rect" }),
      frame("b"),
      frame("c"),
    ];
    expect(ids(getSlides(elements))).toEqual(["a", "b", "c"]);
  });

  it("puts explicitly ordered frames first, then the rest in scene order", () => {
    const elements = [frame("a"), frame("b", 1), frame("c", 0), frame("d")];
    expect(ids(getSlides(elements))).toEqual(["c", "b", "a", "d"]);
  });

  it("skips deleted frames", () => {
    const elements = [
      frame("a"),
      API.createElement({ type: "frame", id: "b", isDeleted: true }),
    ];
    expect(ids(getSlides(elements))).toEqual(["a"]);
  });
});

const createAPI = (initial: ExcalidrawElement[]) => {
  let elements: readonly ExcalidrawElement[] = initial;
  const updateScene = vi.fn(
    ({ elements: next }: { elements: readonly ExcalidrawElement[] }) => {
      elements = next;
    },
  );
  const api = {
    getSceneElementsIncludingDeleted: () => elements,
    updateScene,
  } as unknown as ExcalidrawImperativeAPI;
  return { api, updateScene, getElements: () => elements };
};

describe("moveSlide", () => {
  it("reorders slides and persists the order on every frame", () => {
    const rect = API.createElement({ type: "rectangle", id: "rect" });
    const { api, getElements } = createAPI([
      frame("a"),
      rect,
      frame("b"),
      frame("c"),
    ]);

    moveSlide(api, 2, 0);

    expect(ids(getSlides(getElements()))).toEqual(["c", "a", "b"]);
    // scene (z-)order is untouched
    expect(ids(getElements())).toEqual(["a", "rect", "b", "c"]);
    // non-frames are passed through as is
    expect(getElements()[1]).toBe(rect);
    expect(
      getElements()
        .filter((element) => element.type === "frame")
        .map((element) => element.customData?.presentationIndex),
    ).toEqual([1, 2, 0]);
  });

  it("keeps other customData and bumps versions so changes sync", () => {
    const a = withCustomData(API.createElement({ type: "frame", id: "a" }), {
      foo: "bar",
    });
    const { api, getElements } = createAPI([a, frame("b")]);

    moveSlide(api, 0, 1);

    const nextA = getElements()[0];
    expect(nextA.customData).toEqual({ foo: "bar", presentationIndex: 1 });
    expect(nextA.version).toBeGreaterThan(a.version);
  });

  it("keeps the order when saved to and loaded from a .excalidraw file", () => {
    const { api, getElements } = createAPI([frame("a"), frame("b")]);
    moveSlide(api, 1, 0);

    const json = JSON.parse(serializeAsJSON(getElements(), {}, {}, "local"));
    const restored = restoreElements(json.elements, null);

    expect(ids(getSlides(restored))).toEqual(["b", "a"]);
  });

  it("is a no-op when the slide doesn't move", () => {
    const { api, updateScene } = createAPI([frame("a"), frame("b")]);
    moveSlide(api, 0, 0);
    moveSlide(api, 0, -1);
    moveSlide(api, 5, 1);
    expect(updateScene).not.toHaveBeenCalled();
  });
});

describe("repeated slides", () => {
  it("shows a slide again after any position, and keeps it in files", () => {
    const { api, getElements } = createAPI([
      frame("tier"),
      frame("a"),
      frame("b"),
      frame("c"),
    ]);

    // tier, a, b, tier, c, tier
    insertSlideAfter(api, 2, "tier");
    insertSlideAfter(api, 4, "tier");
    expect(ids(getSlides(getElements()))).toEqual([
      "tier",
      "a",
      "b",
      "tier",
      "c",
      "tier",
    ]);
    expect(getElements()[0].customData?.presentationIndex).toEqual([0, 3, 5]);

    const json = JSON.parse(serializeAsJSON(getElements(), {}, {}, "local"));
    expect(ids(getSlides(restoreElements(json.elements, null)))).toEqual([
      "tier",
      "a",
      "b",
      "tier",
      "c",
      "tier",
    ]);
  });

  it("moves one showing of a repeated slide", () => {
    const { api, getElements } = createAPI([frame("tier"), frame("a")]);
    insertSlideAfter(api, 1, "tier");
    moveSlide(api, 2, 1);
    expect(ids(getSlides(getElements()))).toEqual(["tier", "tier", "a"]);
  });

  it("removes a repeat but never a slide's only showing", () => {
    const { api, getElements } = createAPI([frame("tier"), frame("a")]);
    insertSlideAfter(api, 1, "tier");
    removeSlideShowing(api, 1);
    expect(ids(getSlides(getElements()))).toEqual(["tier", "a", "tier"]);
    removeSlideShowing(api, 0);
    expect(ids(getSlides(getElements()))).toEqual(["a", "tier"]);
    expect(getElements()[0].customData?.presentationIndex).toBe(1);
    removeSlideShowing(api, 1);
    expect(ids(getSlides(getElements()))).toEqual(["a", "tier"]);
  });
});

describe("live slides", () => {
  it("toggles live and stores only when on", () => {
    const { api, getElements } = createAPI([frame("a")]);
    setSlideLive(api, "a", true);
    expect(isSlideLive(getSlides(getElements())[0])).toBe(true);
    setSlideLive(api, "a", false);
    expect(getElements()[0].customData).toEqual({});
  });
});

describe("createImagePdf", () => {
  // jsdom's Blob has no `arrayBuffer()`
  const readText = (blob: Blob) =>
    new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () =>
        resolve(new TextDecoder("latin1").decode(reader.result as ArrayBuffer));
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(blob);
    });

  it("writes one page per image with a valid xref table", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const blob = createImagePdf(
      [
        {
          jpeg,
          imageWidth: 4,
          imageHeight: 3,
          pageWidth: 960,
          pageHeight: 720,
        },
        {
          jpeg,
          imageWidth: 1,
          imageHeight: 1,
          pageWidth: 500.5,
          pageHeight: 500.5,
        },
      ],
      { title: "Hi" },
    );
    const text = await readText(blob);

    expect(blob.type).toBe("application/pdf");
    expect(text.startsWith("%PDF-1.4\n")).toBe(true);
    expect(text).toContain("/Count 2");
    expect(text).toContain("/MediaBox [0 0 960 720]");
    expect(text).toContain("/MediaBox [0 0 500.50 500.50]");
    expect(text).toContain("/Title <FEFF00480069>");

    // every xref entry must point at the start of its object
    const xrefStart = Number(/startxref\n(\d+)/.exec(text)![1]);
    expect(text.slice(xrefStart, xrefStart + 4)).toBe("xref");
    const entries = text
      .slice(xrefStart)
      .split("\n")
      .filter((line) => / 00000 n $/.test(line));
    expect(entries).toHaveLength(9);
    entries.forEach((entry, i) => {
      const offset = Number(entry.slice(0, 10));
      expect(text.slice(offset).startsWith(`${i + 1} 0 obj`)).toBe(true);
    });
  });

  it("throws without pages", () => {
    expect(() => createImagePdf([])).toThrow();
  });
});

describe("per-slide drawing replay", () => {
  it("is on by default and toggles undoably on the frame", () => {
    const rect = API.createElement({ type: "rectangle", id: "rect" });
    const a = withCustomData(API.createElement({ type: "frame", id: "a" }), {
      presentationIndex: 0,
    });
    const { api, updateScene, getElements } = createAPI([a, rect, frame("b")]);
    const slide = (id: string) =>
      getSlides(getElements()).find((slide) => slide.id === id)!;

    expect(isSlideReplayEnabled(slide("a"))).toBe(true);

    setSlideReplayEnabled(api, "a", false);
    expect(isSlideReplayEnabled(slide("a"))).toBe(false);
    expect(isSlideReplayEnabled(slide("b"))).toBe(true);
    expect(slide("a").customData).toEqual({
      presentationIndex: 0,
      replayDrawing: false,
    });
    expect(slide("a").version).toBeGreaterThan(a.version);
    expect(getElements()[1]).toBe(rect);
    expect(updateScene).toHaveBeenLastCalledWith(
      expect.objectContaining({ captureUpdate: "IMMEDIATELY" }),
    );

    // turning it back on removes the key (the default isn't stored)
    setSlideReplayEnabled(api, "a", true);
    expect(slide("a").customData).toEqual({ presentationIndex: 0 });
  });

  it("survives saving to a .excalidraw file", () => {
    const { api, getElements } = createAPI([frame("a")]);
    setSlideReplayEnabled(api, "a", false);

    const json = JSON.parse(serializeAsJSON(getElements(), {}, {}, "local"));
    const [restored] = getSlides(restoreElements(json.elements, null));

    expect(isSlideReplayEnabled(restored)).toBe(false);
  });
});

describe("per-element drawing replay", () => {
  it("turns replay off/on for several elements in one undoable update", () => {
    const a = API.createElement({ type: "rectangle", id: "a" });
    const b = API.createElement({ type: "ellipse", id: "b" });
    const c = API.createElement({ type: "arrow", id: "c" });
    const { api, updateScene, getElements } = createAPI([a, b, c]);

    setReplayEnabled(api, new Set(["a", "b"]), false);
    expect(updateScene).toHaveBeenCalledTimes(1);
    expect(updateScene).toHaveBeenLastCalledWith(
      expect.objectContaining({ captureUpdate: "IMMEDIATELY" }),
    );
    expect(getElements().map((element) => element.customData)).toEqual([
      { replayDrawing: false },
      { replayDrawing: false },
      undefined,
    ]);
    expect(getElements()[2]).toBe(c);

    // no-op when nothing changes
    setReplayEnabled(api, new Set(["a", "b"]), false);
    expect(updateScene).toHaveBeenCalledTimes(1);

    setReplayEnabled(api, new Set(["a"]), true);
    expect(getElements()[0].customData).toEqual({});
  });
});
