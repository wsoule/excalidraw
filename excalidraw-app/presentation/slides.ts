import { arrayToMap } from "@excalidraw/common";
import {
  CaptureUpdateAction,
  Fonts,
  exportToCanvas,
  exportToSvg,
  newElementWith,
} from "@excalidraw/excalidraw";
import {
  containsCJK,
  getBoundTextElement,
  getContainerElement,
  getElementsOverlappingFrame,
  isFrameLikeElement,
  isTextElement,
} from "@excalidraw/element";

import type {
  ExcalidrawElement,
  ExcalidrawFrameLikeElement,
  ExcalidrawTextElement,
  NonDeleted,
  NonDeletedExcalidrawElement,
} from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";

import { REPLAY_ENABLED_KEY, isReplayEnabled } from "./drawingTiming";
import { createImagePdf } from "./pdf";

import type { PdfImagePage } from "./pdf";

/**
 * Slide order is persisted on each frame's `customData`, so it travels with
 * the scene (saved .excalidraw files, share links, collaboration): a number,
 * or a list of numbers for a slide that's shown more than once (e.g. a tier
 * list you come back to between other slides).
 */
const SLIDE_ORDER_KEY = "presentationIndex";

/**
 * Live slides are shown as the real canvas while presenting, so their
 * elements can be dragged around (and the changes are kept).
 */
const SLIDE_LIVE_KEY = "presentationLive";

export type Slide = NonDeleted<ExcalidrawFrameLikeElement>;

const isOrderValue = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const getSlideOrders = (frame: ExcalidrawFrameLikeElement): number[] | null => {
  const value = frame.customData?.[SLIDE_ORDER_KEY];
  if (isOrderValue(value)) {
    return [value];
  }
  if (Array.isArray(value)) {
    const orders = value.filter(isOrderValue);
    return orders.length ? orders : null;
  }
  return null;
};

/**
 * Slides in presentation order (a frame shown more than once is in the list
 * more than once): positions stored on frames first, then frames that were
 * never ordered, in scene order (i.e. order of creation).
 */
export const getSlides = (elements: readonly ExcalidrawElement[]): Slide[] => {
  return elements
    .filter(
      (element): element is Slide =>
        !element.isDeleted && isFrameLikeElement(element),
    )
    .flatMap((frame, sceneIndex) =>
      (getSlideOrders(frame) ?? [null]).map((order) => ({
        frame,
        sceneIndex,
        order,
      })),
    )
    .sort((a, b) => {
      if (a.order !== null && b.order !== null && a.order !== b.order) {
        return a.order - b.order;
      }
      if (a.order !== null && b.order === null) {
        return -1;
      }
      if (a.order === null && b.order !== null) {
        return 1;
      }
      return a.sceneIndex - b.sceneIndex;
    })
    .map(({ frame }) => frame);
};

/** How many times each slide is shown. */
export const countSlideShows = (slides: readonly Slide[]) => {
  const counts = new Map<string, number>();
  for (const slide of slides) {
    counts.set(slide.id, (counts.get(slide.id) ?? 0) + 1);
  }
  return counts;
};

/** Persists `slides` (by id, repeats allowed) as the presentation order. */
const saveSlideOrder = (
  api: ExcalidrawImperativeAPI,
  slideIds: readonly string[],
) => {
  const positions = new Map<string, number[]>();
  slideIds.forEach((id, index) => {
    positions.set(id, [...(positions.get(id) ?? []), index]);
  });

  let didChange = false;
  const elements = api.getSceneElementsIncludingDeleted().map((element) => {
    const orders = positions.get(element.id);
    if (!orders || !isFrameLikeElement(element) || element.isDeleted) {
      return element;
    }
    const value = orders.length === 1 ? orders[0] : orders;
    const current = getSlideOrders(element);
    if (
      current &&
      current.length === orders.length &&
      current.every((order, i) => order === orders[i]) &&
      Array.isArray(element.customData?.[SLIDE_ORDER_KEY]) ===
        Array.isArray(value)
    ) {
      return element;
    }
    didChange = true;
    return newElementWith(element, {
      customData: { ...element.customData, [SLIDE_ORDER_KEY]: value },
    });
  });

  if (didChange) {
    api.updateScene({
      elements,
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });
  }
};

const currentSlideIds = (api: ExcalidrawImperativeAPI) =>
  getSlides(api.getSceneElementsIncludingDeleted()).map((slide) => slide.id);

/**
 * Moves the slide at `fromIndex` (a position in the presentation, not a
 * frame: a slide shown twice has two) to `toIndex`.
 */
export const moveSlide = (
  api: ExcalidrawImperativeAPI,
  fromIndex: number,
  toIndex: number,
) => {
  const slideIds = currentSlideIds(api);
  if (fromIndex < 0 || fromIndex >= slideIds.length) {
    return;
  }
  const clampedToIndex = Math.max(0, Math.min(slideIds.length - 1, toIndex));
  if (clampedToIndex === fromIndex) {
    return;
  }
  const [moved] = slideIds.splice(fromIndex, 1);
  slideIds.splice(clampedToIndex, 0, moved);
  saveSlideOrder(api, slideIds);
};

/** Shows the slide `slideId` (again) right after position `afterIndex`. */
export const insertSlideAfter = (
  api: ExcalidrawImperativeAPI,
  afterIndex: number,
  slideId: string,
) => {
  const slideIds = currentSlideIds(api);
  if (!slideIds.includes(slideId)) {
    return;
  }
  const at = Math.max(0, Math.min(slideIds.length, afterIndex + 1));
  slideIds.splice(at, 0, slideId);
  saveSlideOrder(api, slideIds);
};

/**
 * Removes one showing of a slide that's shown more than once (the frame
 * itself stays; a slide shown once can't be removed this way).
 */
export const removeSlideShowing = (
  api: ExcalidrawImperativeAPI,
  index: number,
) => {
  const slideIds = currentSlideIds(api);
  const id = slideIds[index];
  if (!id || slideIds.filter((slideId) => slideId === id).length < 2) {
    return;
  }
  slideIds.splice(index, 1);
  saveSlideOrder(api, slideIds);
};

/** Whether presenting the slide shows the editable canvas. */
export const isSlideLive = (slide: ExcalidrawFrameLikeElement) =>
  slide.customData?.[SLIDE_LIVE_KEY] === true;

export const setSlideLive = (
  api: ExcalidrawImperativeAPI,
  slideId: string,
  live: boolean,
) => {
  api.updateScene({
    elements: api.getSceneElementsIncludingDeleted().map((element) => {
      if (
        element.id !== slideId ||
        !isFrameLikeElement(element) ||
        isSlideLive(element) === live
      ) {
        return element;
      }
      const { [SLIDE_LIVE_KEY]: _, ...customData } = element.customData ?? {};
      return newElementWith(element, {
        customData: live
          ? { ...customData, [SLIDE_LIVE_KEY]: true }
          : customData,
      });
    }),
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
};

/** Whether presenting the slide replays how it was drawn (on by default). */
export const isSlideReplayEnabled = (slide: ExcalidrawFrameLikeElement) =>
  isReplayEnabled(slide);

/**
 * Turns replay on/off for slides (frames) or elements (off: already there
 * when the slide appears). Only the non-default is stored.
 */
export const setReplayEnabled = (
  api: ExcalidrawImperativeAPI,
  elementIds: ReadonlySet<string>,
  enabled: boolean,
) => {
  let didChange = false;
  const elements = api.getSceneElementsIncludingDeleted().map((element) => {
    if (
      !elementIds.has(element.id) ||
      element.isDeleted ||
      isReplayEnabled(element) === enabled
    ) {
      return element;
    }
    didChange = true;
    const { [REPLAY_ENABLED_KEY]: _, ...customData } = element.customData ?? {};
    return newElementWith(element, {
      customData: enabled
        ? customData
        : { ...customData, [REPLAY_ENABLED_KEY]: false },
    });
  });
  if (didChange) {
    api.updateScene({
      elements,
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });
  }
};

export const setSlideReplayEnabled = (
  api: ExcalidrawImperativeAPI,
  slideId: string,
  enabled: boolean,
) => setReplayEnabled(api, new Set([slideId]), enabled);

export type SlideRenderInput = {
  elements: readonly NonDeletedExcalidrawElement[];
  files: BinaryFiles;
  appState: Pick<AppState, "viewBackgroundColor" | "theme">;
};

export const getSlideRenderInput = (
  api: ExcalidrawImperativeAPI,
): SlideRenderInput => {
  const appState = api.getAppState();
  return {
    elements: api.getSceneElements(),
    files: api.getFiles(),
    appState: {
      viewBackgroundColor: appState.viewBackgroundColor,
      theme: appState.theme,
    },
  };
};

export const getExportAppState = (input: SlideRenderInput) => ({
  exportBackground: true,
  viewBackgroundColor: input.appState.viewBackgroundColor,
  exportWithDarkMode: input.appState.theme === "dark",
});

/**
 * What exporting the slide needs, instead of the whole deck: what's on it, and
 * labels and their containers even if just one of the two is on it (they're
 * positioned by each other; the export leaves out what's not on the slide).
 */
export const getSlideElements = (
  slide: Slide,
  { elements }: Pick<SlideRenderInput, "elements">,
): NonDeletedExcalidrawElement[] => {
  const elementsMap = arrayToMap(elements);
  const needed = new Set<string>();
  for (const element of getElementsOverlappingFrame(
    elements,
    slide,
    elementsMap,
  )) {
    needed.add(element.id);
    const other = isTextElement(element)
      ? getContainerElement(element, elementsMap)
      : getBoundTextElement(element, elementsMap);
    if (other) {
      needed.add(other.id);
    }
  }
  return elements.filter((element) => needed.has(element.id));
};

type FontText = Pick<
  ExcalidrawTextElement,
  "type" | "fontFamily" | "originalText"
>;

const makeFontFaces = (texts: readonly FontText[]) =>
  Fonts.generateFontFaceDeclarations(texts as ExcalidrawTextElement[]);

/**
 * Fonts by family, as embedded in the slides of a deck. Usually `@font-face`
 * rules with all glyphs the deck uses: making them is slow, and most slides
 * use the same families.
 *
 * With CJK text in the deck that can be 200+ font files, so each slide gets
 * just its own glyphs. The CJK font is there for all of them though (other
 * characters can come from it too), hence `cjk`: a character that adds it.
 */
type DeckFont = { rules: Promise<string[]> } | { cjk: FontText };

const deckFonts = new WeakMap<SlideRenderInput, Map<number, DeckFont>>();

const getDeckFonts = (input: SlideRenderInput) => {
  const fonts = deckFonts.get(input) ?? new Map<number, DeckFont>();
  deckFonts.set(input, fonts);
  return fonts;
};

const makeDeckFont = (fontFamily: number, input: SlideRenderInput) => {
  const texts = input.elements
    .filter(isTextElement)
    .filter((text) => text.fontFamily === fontFamily);

  for (const text of texts) {
    const character = Array.from(text.originalText).find(containsCJK);
    if (character) {
      return { cjk: { ...text, originalText: character } };
    }
  }

  const fonts = getDeckFonts(input);
  const rules = makeFontFaces(texts).then((fontFaces) => {
    // a font that couldn't be fetched (offline?): the next slide tries again
    if (!fontFaces.every((rule) => rule.includes("url(data:"))) {
      fonts.delete(fontFamily);
    }
    return fontFaces;
  });
  return { rules };
};

const getSlideFontFaces = async (
  slideElements: readonly NonDeletedExcalidrawElement[],
  input: SlideRenderInput,
): Promise<string[]> => {
  const texts = slideElements.filter(isTextElement);
  const families = new Set(texts.map((text) => text.fontFamily));
  const fonts = getDeckFonts(input);

  const fontFaces = await Promise.all(
    Array.from(families, (fontFamily) => {
      const font = fonts.get(fontFamily) ?? makeDeckFont(fontFamily, input);
      fonts.set(fontFamily, font);
      return "rules" in font
        ? font.rules
        : makeFontFaces([
            ...texts.filter((text) => text.fontFamily === fontFamily),
            font.cjk,
          ]);
    }),
  );
  return fontFaces.flat();
};

/** Renders a slide as SVG, sized by whatever it's put in. */
export const renderSlideToSvg = async (
  slide: Slide,
  input: SlideRenderInput,
  opts?: { markElementIds?: boolean },
): Promise<SVGSVGElement> => {
  const elements = getSlideElements(slide, input);
  const [svg, fontFaces] = await Promise.all([
    exportToSvg({
      elements,
      appState: getExportAppState(input),
      files: input.files,
      exportingFrame: slide,
      exportPadding: 0,
      skipInliningFonts: true,
      ...opts,
    }),
    getSlideFontFaces(elements, input),
  ]);
  svg.querySelector("style.style-fonts")!.textContent = fontFaces.join("\n");
  svg.removeAttribute("width");
  svg.removeAttribute("height");
  return svg;
};

/** Renders a slide as a picture (vector, crisp at any screen size). */
export const renderSlideToSvgUrl = async (
  slide: Slide,
  input: SlideRenderInput,
): Promise<string> => {
  const svg = await renderSlideToSvg(slide, input);
  const blob = new Blob([new XMLSerializer().serializeToString(svg)], {
    type: "image/svg+xml",
  });
  return URL.createObjectURL(blob);
};

/**
 * The slide to make a picture of next: the one that's shown, then the ones
 * you can go to from there, then the rest onwards from it.
 */
export const getNextSlideToRender = (
  slides: readonly Slide[],
  /** ids of slides without a picture */
  pending: ReadonlySet<string>,
  index: number,
): Slide | undefined =>
  [
    slides[index],
    slides[index + 1],
    slides[index - 1],
    ...slides.slice(index),
    ...slides.slice(0, index),
  ].find((slide) => slide && pending.has(slide.id));

/** Longest PDF page side in points (13.33in, the size of a 16:9 slide deck) */
const PDF_PAGE_MAX_SIDE = 960;
/** Keep below mobile Safari's canvas limits. */
const PDF_IMAGE_MAX_SIDE = 4096;
const PDF_IMAGE_MAX_AREA = 4096 * 4096 * 0.9;
const PDF_IMAGE_SCALE = 2;
const PDF_JPEG_QUALITY = 0.92;

const canvasToJpeg = (canvas: HTMLCanvasElement) =>
  new Promise<Uint8Array>((resolve, reject) => {
    canvas.toBlob(
      async (blob) => {
        if (!blob) {
          reject(new Error("Couldn't render slide"));
          return;
        }
        resolve(new Uint8Array(await blob.arrayBuffer()));
      },
      "image/jpeg",
      PDF_JPEG_QUALITY,
    );
  });

export const exportSlidesToPdf = async (
  slides: readonly Slide[],
  input: SlideRenderInput,
  opts: {
    title: string;
    onProgress?: (done: number, total: number) => void;
  },
): Promise<Blob> => {
  const pages: PdfImagePage[] = [];

  for (const slide of slides) {
    opts.onProgress?.(pages.length, slides.length);

    const canvas = await exportToCanvas({
      elements: getSlideElements(slide, input),
      appState: getExportAppState(input),
      files: input.files,
      exportingFrame: slide,
      getDimensions: (width, height) => {
        const scale = Math.min(
          PDF_IMAGE_SCALE,
          PDF_IMAGE_MAX_SIDE / Math.max(width, height),
          Math.sqrt(PDF_IMAGE_MAX_AREA / (width * height)),
        );
        return {
          width: Math.max(1, Math.round(width * scale)),
          height: Math.max(1, Math.round(height * scale)),
          scale,
        };
      },
    });

    const jpeg = await canvasToJpeg(canvas);
    const pageScale =
      PDF_PAGE_MAX_SIDE / Math.max(slide.width, slide.height, 1);
    pages.push({
      jpeg,
      imageWidth: canvas.width,
      imageHeight: canvas.height,
      pageWidth: Math.max(1, slide.width * pageScale),
      pageHeight: Math.max(1, slide.height * pageScale),
    });

    // release canvas memory early (matters on iPad)
    canvas.width = 0;
    canvas.height = 0;
  }

  opts.onProgress?.(pages.length, slides.length);

  return createImagePdf(pages, { title: opts.title });
};

export const downloadBlob = (blob: Blob, fileName: string) => {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // give the browser time to start the download before revoking
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
};

/** Exports all slides of the current scene and downloads the PDF. */
export const exportPresentationToPdf = async (api: ExcalidrawImperativeAPI) => {
  const input = getSlideRenderInput(api);
  const slides = getSlides(input.elements);

  if (!slides.length) {
    api.setToast({
      message: "Add a frame (F) for each slide before exporting to PDF.",
      closable: true,
    });
    return;
  }

  const title = api.getName() || "Presentation";

  try {
    const blob = await exportSlidesToPdf(slides, input, {
      title,
      onProgress: (done, total) =>
        api.setToast({
          message: `Exporting PDF… ${done}/${total}`,
          duration: Infinity,
        }),
    });
    downloadBlob(blob, `${title}.pdf`);
    api.setToast({
      message: `Exported ${slides.length} slide${
        slides.length === 1 ? "" : "s"
      } to PDF`,
    });
  } catch (error: any) {
    console.error(error);
    api.setToast({
      message: `Couldn't export PDF: ${error?.message || error}`,
      closable: true,
    });
  }
};
