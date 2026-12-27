import React, { lazy, Suspense } from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import "./styles.css";

const Launcher = lazy(() => import("./Launcher"));
const Settings = lazy(() => import("./Settings"));
const ClipboardPopup = lazy(() => import("./ClipboardPopup"));
const TranslatePopup = lazy(() => import("./TranslatePopup"));
const ScreenshotOverlay = lazy(() => import("./ScreenshotOverlay"));
const CaptureBar = lazy(() => import("./CaptureBar"));
const CaptureToast = lazy(() => import("./CaptureToast"));
const GifPreview = lazy(() => import("./GifPreview"));
const ScrollPreview = lazy(() => import("./ScrollPreview"));
const PinWindow = lazy(() => import("./PinWindow"));
const PinToolbar = lazy(() => import("./PinToolbar"));

const label = getCurrentWindow().label;
document.documentElement.dataset.window = label;

const rootEl =
  label === "settings" ? (
    <Settings />
  ) : label === "clipboard" ? (
    <ClipboardPopup />
  ) : label === "translate" ? (
    <TranslatePopup />
  ) : label === "screenshot" ? (
    <ScreenshotOverlay />
  ) : label === "capture-bar" ? (
    <CaptureBar />
  ) : label === "capture-toast" ? (
    <CaptureToast />
  ) : label === "gif-preview" ? (
    <GifPreview />
  ) : label === "scroll-preview" ? (
    <ScrollPreview />
  ) : label === "pin-bar" ? (
    <PinToolbar />
  ) : label.startsWith("pin-") ? (
    <PinWindow pinId={label} />
  ) : (
    <Launcher />
  );

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Suspense fallback={null}>{rootEl}</Suspense>
  </React.StrictMode>,
);
