/**
 * Bridge to a native host app (the iPad "Slides" app), which runs this
 * build offline in a WKWebView and keeps one `.excalidraw` file per
 * presentation.
 *
 * In the native host:
 * - the scene comes from `window.__SLIDES_DECK__` (injected before load),
 *   not from localStorage, and is saved back to the host on every change
 * - downloads (PNG, SVG, PDF, video, .excalidraw) go to the host, which
 *   shows the share sheet
 * - collaboration, share links and tab sync are off
 */
import { debounce } from "@excalidraw/common";
import {
  exportToBlob,
  getNonDeletedElements,
  serializeAsJSON,
} from "@excalidraw/excalidraw";
import { cleanAppStateForExport } from "@excalidraw/excalidraw/appState";

import type {
  AppState,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";
import type { ExcalidrawElement } from "@excalidraw/element/types";

import { getSlides } from "../presentation/slides";

type HostMessage =
  | { type: "ready" }
  | { type: "save"; json: string; name: string; slides: number }
  | { type: "thumbnail"; dataURL: string }
  | { type: "download"; name: string; dataURL: string }
  | { type: "close" }
  | { type: "openURL"; url: string };

type NativeDeck = {
  id: string;
  name: string;
  /** parsed `.excalidraw` file, or null for a new presentation */
  scene: any | null;
};

declare global {
  interface Window {
    __SLIDES_DECK__?: NativeDeck;
    webkit?: {
      messageHandlers?: Record<
        string,
        { postMessage: (message: unknown) => void }
      >;
    };
  }
}

const handler = () => window.webkit?.messageHandlers?.slides;

export const isNativeHost = (): boolean =>
  !!handler() && !!window.__SLIDES_DECK__;

const post = (message: HostMessage) => handler()?.postMessage(message);

export const getNativeDeck = () => window.__SLIDES_DECK__ ?? null;

// -----------------------------------------------------------------------------
// saving
// -----------------------------------------------------------------------------

let latest: {
  elements: readonly ExcalidrawElement[];
  appState: AppState;
  files: BinaryFiles;
} | null = null;
let lastSaved: unknown[] | null = null;
let api: ExcalidrawImperativeAPI | null = null;

/**
 * Everything a save is made from, cheap to compare: the editor reports every
 * pan, zoom and selection, and making a big deck's JSON (photos included) just
 * to find that it's the same is slow.
 *
 * Both the element and its version, because elements are changed in place
 * (which always raises the version) as well as replaced.
 */
const getSaveInputs = (
  name: string,
  elements: readonly ExcalidrawElement[],
  appState: AppState,
  files: BinaryFiles,
) => {
  const inputs: unknown[] = [
    name,
    // a handful of settings, whatever the file keeps
    JSON.stringify(cleanAppStateForExport(appState)),
  ];
  for (const element of elements) {
    inputs.push(element, element.version, element.versionNonce);
    if ("fileId" in element && element.fileId) {
      inputs.push(files[element.fileId]);
    }
  }
  return inputs;
};

const isSameSave = (a: unknown[], b: unknown[]) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const writeNow = () => {
  if (!latest) {
    return;
  }
  const { appState, files } = latest;
  // Erased elements stay in the editor (undo needs them) but not in the file:
  // undo doesn't outlive the editor, and there are no live rooms in the
  // native app, where they'd tell others what's gone.
  const elements = getNonDeletedElements(latest.elements);
  latest = null;
  const name = appState.name || getNativeDeck()?.name || "Untitled";
  const inputs = getSaveInputs(name, elements, appState, files);
  if (lastSaved && isSameSave(inputs, lastSaved)) {
    return;
  }
  post({
    type: "save",
    json: serializeAsJSON(elements, appState, files, "local", 0),
    name,
    slides: getSlides(elements).length,
  });
  lastSaved = inputs;
  saveThumbnail();
};

/**
 * Saving a big deck takes long enough to make the pen stutter, so it waits
 * for a pause, and never happens while something's being drawn. (Going to the
 * background or closing the deck saves right away.)
 */
const SAVE_DELAY = 1500;
/** drawing without a pause: save between two strokes at least this often */
const SAVE_MAX_WAIT = 15_000;
const THUMBNAIL_DELAY = 10_000;

const pointersDown = new Set<number>();
let unsavedSince = 0;

const writeWhenIdle = () => {
  if (pointersDown.size) {
    debouncedWrite();
    return;
  }
  unsavedSince = 0;
  writeNow();
};

const debouncedWrite = debounce(writeWhenIdle, SAVE_DELAY);

const flushWrite = () => {
  debouncedWrite.cancel();
  unsavedSince = 0;
  writeNow();
};

const trackPointers = () => {
  const options = { capture: true };
  window.addEventListener(
    "pointerdown",
    (event) => {
      // (a pen can't be down twice: its end got lost)
      if (event.pointerType !== "touch") {
        pointersDown.clear();
      }
      pointersDown.add(event.pointerId);
      saveThumbnail.cancel();
    },
    options,
  );
  const onPointerEnd = (event: PointerEvent) => {
    pointersDown.delete(event.pointerId);
    if (
      !pointersDown.size &&
      unsavedSince &&
      Date.now() - unsavedSince > SAVE_MAX_WAIT
    ) {
      // once the editor has finished the stroke
      window.setTimeout(flushWrite);
    }
  };
  window.addEventListener("pointerup", onPointerEnd, options);
  window.addEventListener("pointercancel", onPointerEnd, options);
};

const renderThumbnail = async () => {
  if (!api) {
    return;
  }
  try {
    const elements = getNonDeletedElements(
      api.getSceneElementsIncludingDeleted(),
    );
    const [firstSlide] = getSlides(elements);
    const appState = api.getAppState();
    const blob = await exportToBlob({
      elements,
      files: api.getFiles(),
      appState: {
        ...appState,
        exportBackground: true,
        exportWithDarkMode: false,
        frameRendering: {
          ...appState.frameRendering,
          name: false,
          outline: false,
        },
      },
      exportingFrame: firstSlide ?? null,
      maxWidthOrHeight: 480,
      mimeType: "image/png",
    });
    post({ type: "thumbnail", dataURL: await blobToDataURL(blob) });
  } catch (error) {
    console.warn("thumbnail failed", error);
  }
};

const saveThumbnail = debounce(() => {
  renderThumbnail();
}, THUMBNAIL_DELAY);

export const nativeHost = {
  attach(excalidrawAPI: ExcalidrawImperativeAPI) {
    api = excalidrawAPI;
  },
  save(
    elements: readonly ExcalidrawElement[],
    appState: AppState,
    files: BinaryFiles,
  ) {
    latest = { elements, appState, files };
    unsavedSince ||= Date.now();
    debouncedWrite();
  },
  flush() {
    flushWrite();
  },
  async close() {
    flushWrite();
    saveThumbnail.cancel();
    // the library shows it as soon as the editor closes
    await renderThumbnail();
    post({ type: "close" });
  },
  ready() {
    post({ type: "ready" });
  },
};

// -----------------------------------------------------------------------------
// downloads & external links
// -----------------------------------------------------------------------------

const blobToDataURL = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

const sendDownload = async (href: string, name: string) => {
  const blob = await (await fetch(href)).blob();
  post({ type: "download", name, dataURL: await blobToDataURL(blob) });
};

/**
 * WKWebView ignores `<a download>`, which is how every export here
 * (browser-fs-access fallback, PDF, video) saves files. Hand them to the
 * host instead.
 */
export const installNativeHostHooks = () => {
  if (!isNativeHost()) {
    return;
  }
  const originalClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    const href = this.href;
    if (this.hasAttribute("download") && /^(blob|data):/.test(href)) {
      sendDownload(href, this.download || "download").catch((error) =>
        console.error("download failed", error),
      );
      return;
    }
    if (/^https?:/.test(href) && this.target === "_blank") {
      post({ type: "openURL", url: href });
      return;
    }
    return originalClick.call(this);
  };

  const originalOpen = window.open.bind(window);
  window.open = ((url?: string | URL, ...rest: any[]) => {
    const href = url ? String(url) : "";
    if (/^https?:/.test(href)) {
      post({ type: "openURL", url: href });
      return null;
    }
    return originalOpen(url as any, ...rest);
  }) as typeof window.open;

  trackPointers();
  document.documentElement.classList.add("native-host");

  window.addEventListener("pagehide", () => nativeHost.flush());
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      nativeHost.flush();
    }
  });
};
