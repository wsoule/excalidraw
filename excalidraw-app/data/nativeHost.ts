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

export const isNativeHost = (): boolean => !!handler() && !!window.__SLIDES_DECK__;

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
let lastSavedJSON: string | null = null;
let api: ExcalidrawImperativeAPI | null = null;

const writeNow = () => {
  if (!latest) {
    return;
  }
  const { elements, appState, files } = latest;
  latest = null;
  const json = serializeAsJSON(elements, appState, files, "local");
  if (json === lastSavedJSON) {
    return;
  }
  lastSavedJSON = json;
  post({
    type: "save",
    json,
    name: appState.name || getNativeDeck()?.name || "Untitled",
    slides: getSlides(getNonDeletedElements(elements)).length,
  });
  saveThumbnail();
};

const debouncedWrite = debounce(writeNow, 400);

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
}, 2000);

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
    debouncedWrite();
  },
  flush() {
    debouncedWrite.flush();
  },
  async close() {
    debouncedWrite.flush();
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

  window.addEventListener("pagehide", () => nativeHost.flush());
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      nativeHost.flush();
    }
  });
};
