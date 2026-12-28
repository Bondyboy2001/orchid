import { mount } from "svelte";
import App from "./App.svelte";
import { createBackend, createSyncBackend } from "./lib/ipc";
import { guardPreventScroll } from "./lib/preventScroll";
import { savedStartupTabs } from "./lib/startup";
import { defaultStorage } from "./lib/storage";
import { preloadViewer } from "./lib/views";
import { otherWindow } from "./lib/window";
import "./app.css";

guardPreventScroll();
performance.mark?.("orchid:main");

function preloadLastActive() {
  if (otherWindow) return;
  const tabs = savedStartupTabs(defaultStorage());
  // pdf.js is heavy, so it only loads this early with a PDF alone: beside a
  // text pane, `app.start()` loads it, past first paint if it isn't focused.
  const reading = tabs.some((t) => t.text);
  for (const { viewer, focused } of tabs) {
    if (viewer && (viewer !== "pdf" || (focused && !reading))) void preloadViewer(viewer);
  }
}

const target = document.getElementById("app")!;
const sync = createSyncBackend();
preloadLastActive();
if (sync) {
  mount(App, { target, props: { backend: sync } });
  performance.mark?.("orchid:mounted");
} else {
  // Not a top-level await: the entry shares its chunk with the startup code,
  // which the mock backend's chunk imports, so awaiting it here would deadlock.
  createBackend().then((backend) => {
    mount(App, { target, props: { backend } });
    performance.mark?.("orchid:mounted");
  });
}
