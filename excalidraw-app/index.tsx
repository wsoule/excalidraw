import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { registerSW } from "virtual:pwa-register";

import "../excalidraw-app/sentry";

import ExcalidrawApp from "./App";
import { installNativeHostHooks, isNativeHost } from "./data/nativeHost";
import { installPalmGuard } from "./palmGuard";

window.__EXCALIDRAW_SHA__ = import.meta.env.VITE_APP_GIT_SHA;
const rootElement = document.getElementById("root")!;
const root = createRoot(rootElement);
installPalmGuard();

if (isNativeHost()) {
  // offline in the iPad Slides app: no service worker, the app bundles us
  installNativeHostHooks();
} else {
  registerSW();
}
root.render(
  <StrictMode>
    <ExcalidrawApp />
  </StrictMode>,
);
