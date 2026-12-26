import { FONT_FAMILY } from "@excalidraw/common";
import { Fonts, exportToSvg } from "@excalidraw/excalidraw";
import { API } from "@excalidraw/excalidraw/tests/helpers/api";
import { act, render, waitFor } from "@excalidraw/excalidraw/tests/test-utils";
import { vi } from "vitest";

import type {
  ExcalidrawElement,
  NonDeletedExcalidrawElement,
} from "@excalidraw/element/types";

import ExcalidrawApp from "../App";
import { appJotaiStore } from "../app-jotai";
import { presentationAtom } from "../presentation/PresentationMode";
import * as slidesModule from "../presentation/slides";
import {
  getExportAppState,
  getNextSlideToRender,
  getSlideElements,
  getSlides,
  renderSlideToSvg,
} from "../presentation/slides";

import type { SlideRenderInput } from "../presentation/slides";

vi.mock("../presentation/slides", async (importOriginal) => {
  const module = await importOriginal<
    typeof import("../presentation/slides")
  >();
  return { ...module, renderSlideToSvgUrl: vi.fn(module.renderSlideToSvgUrl) };
});

const frame = (id: string, x: number) =>
  API.createElement({ type: "frame", id, x, y: 0, width: 400, height: 300 });

const text = (
  id: string,
  x: number,
  content: string,
  opts: Partial<Parameters<typeof API.createElement>[0]> = {},
) =>
  API.createElement({
    type: "text",
    id,
    x,
    y: 20,
    width: 100,
    height: 25,
    text: content,
    ...opts,
  } as any);

const makeInput = (
  elements: readonly ExcalidrawElement[],
  theme: "light" | "dark" = "light",
): SlideRenderInput => ({
  elements: elements as NonDeletedExcalidrawElement[],
  files: {},
  appState: { viewBackgroundColor: "#ffffff", theme },
});

/** slides a, b, c next to each other with things that cross slides */
const trickyDeck = () => {
  const box = {
    ...API.createElement({
      type: "rectangle",
      id: "box",
      x: 20,
      y: 100,
      width: 120,
      height: 80,
      frameId: "a",
    }),
    boundElements: [
      { type: "text" as const, id: "boxText" },
      { type: "arrow" as const, id: "crossing" },
    ],
  };
  const crossing = {
    ...API.createElement({
      type: "arrow",
      id: "crossing",
      x: 150,
      y: 140,
      width: 900,
      height: 20,
      points: [
        [0, 0],
        [900, 20],
      ] as any,
    }),
    startBinding: { elementId: "box", mode: "orbit", fixedPoint: [1, 0.5] },
    endBinding: { elementId: "far", mode: "orbit", fixedPoint: [0, 0.5] },
    boundElements: [{ type: "text" as const, id: "arrowText" }],
  } as ExcalidrawElement;
  return [
    box,
    text("boxText", 30, "in a box", { containerId: "box", frameId: "a" }),
    crossing,
    // (positioned by the arrow: on slide b)
    text("arrowText", 520, "label", { containerId: "crossing" }),
    API.createElement({ type: "ellipse", id: "far", x: 950, y: 120 }),
    // over the edge of slide a, but in it
    API.createElement({
      type: "diamond",
      id: "partly",
      x: 350,
      y: 200,
      width: 200,
      height: 80,
      frameId: "a",
      groupIds: ["group"],
    }),
    API.createElement({
      type: "line",
      id: "grouped",
      x: 10,
      y: 10,
      width: 50,
      height: 50,
      groupIds: ["group"],
      frameId: "a",
    }),
    // on slides a and b, in neither
    API.createElement({
      type: "rectangle",
      id: "both",
      x: 380,
      y: 10,
      width: 160,
      height: 40,
    }),
    API.createElement({
      type: "embeddable",
      id: "embed",
      x: 520,
      y: 200,
      width: 100,
      height: 60,
      frameId: "b",
    }),
    text("mono", 1020, "mono", {
      frameId: "c",
      fontFamily: FONT_FAMILY.Cascadia,
    } as any),
    { ...frame("nested", 1050), y: 50, width: 200, height: 100 },
    text("inNested", 1060, "nested", { frameId: "nested", y: 60 } as any),
    frame("a", 0),
    { ...frame("b", 500), opacity: 50 },
    frame("c", 1000),
  ] as ExcalidrawElement[];
};

/** what's drawn (not the fonts and other slides' clip paths) */
const drawn = (svg: SVGSVGElement) => {
  const copy = svg.cloneNode(true) as SVGSVGElement;
  copy.querySelector("defs")!.remove();
  copy.removeAttribute("width");
  copy.removeAttribute("height");
  // (the label in place of an embed gets a new id every time)
  return copy.outerHTML.replace(/data-id="id\d+"/g, "");
};

describe("slide pictures", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["light", "dark"] as const)(
    "draw the same as an export of the whole deck (%s)",
    async (theme) => {
      const input = makeInput(trickyDeck(), theme);
      const slides = getSlides(input.elements);
      expect(slides.length).toBe(4);

      for (const slide of slides) {
        const wholeDeck = await exportToSvg({
          elements: input.elements,
          appState: getExportAppState(input),
          files: input.files,
          exportingFrame: slide,
          exportPadding: 0,
          skipInliningFonts: true,
        });
        const svg = await renderSlideToSvg(slide, input);
        expect(drawn(svg)).toBe(drawn(wholeDeck));
        for (const [, id] of drawn(svg).matchAll(/url\(#([^)]+)\)/g)) {
          expect(svg.querySelector(`[id="${id}"]`)).not.toBe(null);
        }
      }
    },
  );

  it("take only what's on the slide, and labels with their containers", () => {
    const input = makeInput(trickyDeck());
    const elementIds = Object.fromEntries(
      getSlides(input.elements).map((slide) => [
        slide.id,
        getSlideElements(slide, input).map(({ id }) => id),
      ]),
    );
    expect(elementIds.c).toEqual(
      expect.arrayContaining(["mono", "crossing", "arrowText", "c"]),
    );
    expect(elementIds.c).not.toContain("box");
    expect(elementIds.c).not.toContain("inNested");
    expect(elementIds.a).toEqual(
      expect.arrayContaining(["both", "partly", "arrowText"]),
    );
    expect(elementIds.a).not.toContain("embed");
    expect(elementIds.b).toEqual(expect.arrayContaining(["both", "embed"]));
  });

  describe("fonts", () => {
    const rule = "@font-face { src: url(data:font/woff2;base64,AA); }";
    const makeRules = (rules = [rule]) =>
      vi.spyOn(Fonts, "generateFontFaceDeclarations").mockResolvedValue(rules);
    const texts = (call: any[]) =>
      call[0].map((element: any) => element.originalText);

    it("are made once for the deck, and only the slide's are embedded", async () => {
      const spy = makeRules();
      const input = makeInput([
        text("1", 10, "one", { frameId: "a" }),
        text("2", 510, "two", { frameId: "b" }),
        frame("a", 0),
        frame("b", 500),
        frame("empty", 1000),
      ]);
      const [a, b, empty] = getSlides(input.elements);
      for (const slide of [a, b]) {
        const svg = await renderSlideToSvg(slide, input);
        expect(svg.querySelector("style")!.textContent).toBe(rule);
      }
      expect(spy.mock.calls.map(texts)).toEqual([["one", "two"]]);
      const svg = await renderSlideToSvg(empty, input);
      expect(svg.querySelector("style")!.textContent).toBe("");
    });

    it("are per slide with CJK text, and always have the CJK font", async () => {
      const spy = makeRules();
      const input = makeInput([
        text("1", 10, "one →", { frameId: "a" }),
        text("2", 510, "two 你好", { frameId: "b" }),
        frame("a", 0),
        frame("b", 500),
      ]);
      for (const slide of getSlides(input.elements)) {
        await renderSlideToSvg(slide, input);
      }
      expect(spy.mock.calls.map(texts)).toEqual([
        ["one →", "你"],
        ["two 你好", "你"],
      ]);
    });

    it("are made again after they couldn't be fetched", async () => {
      const spy = makeRules(["@font-face { src: url(https://x/font.woff2); }"]);
      const input = makeInput([
        text("1", 10, "one", { frameId: "a" }),
        frame("a", 0),
      ]);
      const [slide] = getSlides(input.elements);
      await renderSlideToSvg(slide, input);
      spy.mockResolvedValue([rule]);
      const svg = await renderSlideToSvg(slide, input);
      expect(svg.querySelector("style")!.textContent).toBe(rule);
      await renderSlideToSvg(slide, input);
      expect(spy).toHaveBeenCalledTimes(2);
    });
  });

  it("are made for the slide that's shown first, then the ones around it", () => {
    const slides = getSlides([0, 1, 2, 3, 4].map((i) => frame(`${i}`, i)));
    const order = (index: number) => {
      const pending = new Set(slides.map((slide) => slide.id));
      const ids: string[] = [];
      let slide;
      while ((slide = getNextSlideToRender(slides, pending, index))) {
        pending.delete(slide.id);
        ids.push(slide.id);
      }
      return ids.join("");
    };
    expect(order(0)).toBe("01234");
    expect(order(2)).toBe("23140");
    expect(order(4)).toBe("43012");
  });

  it("are made for the slide the presenter jumped to before the rest", async () => {
    const asked: string[] = [];
    const done: (() => void)[] = [];
    vi.mocked(slidesModule.renderSlideToSvgUrl).mockImplementation(
      (slide) =>
        new Promise((resolve) => {
          asked.push(slide.id);
          done.push(() => resolve(`blob:${slide.id}`));
        }),
    );
    await render(<ExcalidrawApp />);
    API.setElements([0, 1, 2, 3, 4].map((i) => frame(`${i}`, i * 500)));
    act(() => appJotaiStore.set(presentationAtom, { startIndex: 0 }));
    await waitFor(() => expect(asked).toEqual(["0"]));

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "End" }));
    });
    for (let i = 0; i < 5; i++) {
      await waitFor(() => expect(asked.length).toBe(i + 1));
      await act(async () => done[i]());
    }
    expect(asked).toEqual(["0", "4", "3", "1", "2"]);
    act(() => appJotaiStore.set(presentationAtom, null));
  });
});
